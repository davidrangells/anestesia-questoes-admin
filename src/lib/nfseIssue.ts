import { adminDb } from "@/lib/firebaseAdmin";
import { secondsFromUnknown } from "@/lib/dateValue";
import {
  createBlingNfseSender,
  createBlingNfseStatusReader,
  describeInvoiceReadiness,
  generateBlingServiceInvoice,
} from "@/lib/bling";
import {
  applyInvoicePatches,
  invoiceBlingId,
  invoiceNfseStatus,
  isBlingInvoice,
  snapshotPatch,
  type InvoiceNfseStatus,
} from "@/lib/nfseStatus";

/**
 * Emissao em lote das NFS-e.
 *
 * Lista as vendas pagas de um periodo que ainda nao tem nota autorizada e,
 * para cada aluno, cria a nota no Bling e a transmite a prefeitura. O lote e
 * conduzido pela tela (um aluno por requisicao), o que mantem cada chamada
 * dentro do tempo da funcao e do limite de requisicoes do Bling.
 */

type RecordData = Record<string, unknown>;

export type IssueAction = "gerar" | "enviar" | "nenhuma" | "bloqueada";

export type IssueCandidate = {
  uid: string;
  aluno: string;
  email: string;
  total: number | null;
  /** Dia do pagamento em Brasilia (YYYY-MM-DD). */
  paidDate: string;
  nfseStatus: InvoiceNfseStatus | null;
  nfseNumber: string | null;
  nfseError: string | null;
  /** Itens do cadastro que impedem a emissao. */
  missing: string[];
  action: IssueAction;
};

function pickString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function ensureArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function brasiliaDay(seconds: number) {
  return new Date((seconds - 3 * 60 * 60) * 1000).toISOString().slice(0, 10);
}

function formatBrDay(day: string) {
  const [year, month, date] = day.split("-");
  return `${date}/${month}/${year}`;
}

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)).filter((item) => item !== undefined) as T;
  }
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value as RecordData)
        .filter(([, nested]) => nested !== undefined)
        .map(([key, nested]) => [key, stripUndefinedDeep(nested)])
    ) as T;
  }
  return value;
}

/** Venda que nao gera nota: cancelada, reembolsada ou ainda nao paga. */
function isBillableEntitlement(entitlement: RecordData) {
  const status = pickString(entitlement.invoiceStatus).toLowerCase();
  if (/cancel|reemb|refund|chargeback|estorn/.test(status)) return false;
  return status === "paid" || status === "ativo" || status === "pago" || entitlement.active === true;
}

/**
 * Nota do Bling que vale para a venda atual: nao cancelada, nao apagada no
 * Bling (404) e criada a partir do pagamento (notas de compras anteriores do
 * mesmo aluno nao contam).
 */
function findActiveInvoice(invoices: RecordData[], paidSeconds: number) {
  const active = invoices.filter((invoice) => {
    if (!isBlingInvoice(invoice)) return false;
    const status = invoiceNfseStatus(invoice);
    if (status === "cancelada") return false;
    if (status === "nao_encontrada" && pickString(invoice.nfseSituacaoRaw) === "404") return false;
    if (!/^\d+$/.test(invoiceBlingId(invoice))) return false;
    const createdSeconds = secondsFromUnknown(invoice.createdAt);
    return createdSeconds === 0 || createdSeconds >= paidSeconds - 24 * 60 * 60;
  });
  return active.length > 0 ? active[active.length - 1]! : null;
}

async function loadStudent(uid: string) {
  const userRef = adminDb.collection("users").doc(uid);
  const [userSnap, profileSnap, entSnap, billingSnap] = await Promise.all([
    userRef.get(),
    userRef.collection("profile").doc("main").get(),
    adminDb.collection("entitlements").doc(uid).get(),
    adminDb.collection("billing_records").doc(uid).get(),
  ]);
  return {
    exists: userSnap.exists,
    user: (userSnap.data() ?? {}) as RecordData,
    profile: (profileSnap.data() ?? {}) as RecordData,
    entitlement: (entSnap.data() ?? {}) as RecordData,
    billing: (billingSnap.data() ?? {}) as RecordData,
  };
}

function buildCandidate(uid: string, student: Awaited<ReturnType<typeof loadStudent>>): IssueCandidate {
  const { user, profile, entitlement, billing } = student;
  const paidSeconds = secondsFromUnknown(entitlement.paidAt);
  const invoice = findActiveInvoice(ensureArray<RecordData>(billing.invoices), paidSeconds);
  const nfseStatus = invoice ? invoiceNfseStatus(invoice) : null;
  const { missing } = describeInvoiceReadiness(profile, user, entitlement);
  const total =
    typeof entitlement.amountPaid === "number" && Number.isFinite(entitlement.amountPaid)
      ? entitlement.amountPaid
      : null;
  if (total == null || total <= 0) missing.push("valor");

  let action: IssueAction;
  if (nfseStatus === "autorizada") action = "nenhuma";
  else if (invoice) action = "enviar";
  else action = missing.length > 0 ? "bloqueada" : "gerar";

  return {
    uid,
    aluno: pickString(profile.name) || pickString(user.name) || "Aluno sem nome",
    email: pickString(user.email) || pickString(entitlement.email),
    total,
    paidDate: paidSeconds ? brasiliaDay(paidSeconds) : "",
    nfseStatus,
    nfseNumber: invoice ? pickString(invoice.nfseNumber) || null : null,
    nfseError: invoice ? pickString(invoice.nfseError) || null : null,
    missing,
    action,
  };
}

/** Vendas pagas entre `from` e `to` (dias em Brasilia, inclusive). */
export async function listIssueCandidates(from: string, to: string) {
  const fromSeconds = Date.parse(`${from}T00:00:00-03:00`) / 1000;
  const toSeconds = Date.parse(`${to}T23:59:59-03:00`) / 1000;
  if (!Number.isFinite(fromSeconds) || !Number.isFinite(toSeconds) || fromSeconds > toSeconds) {
    throw new Error("Período inválido.");
  }

  const entSnap = await adminDb.collection("entitlements").get();
  const uids = entSnap.docs
    .filter((docSnap) => {
      const data = docSnap.data() as RecordData;
      const paid = secondsFromUnknown(data.paidAt);
      return paid >= fromSeconds && paid <= toSeconds && isBillableEntitlement(data);
    })
    .map((docSnap) => docSnap.id);

  const items = await Promise.all(
    uids.map(async (uid) => buildCandidate(uid, await loadStudent(uid)))
  );
  items.sort((a, b) => a.paidDate.localeCompare(b.paidDate) || a.aluno.localeCompare(b.aluno));
  return items;
}

export type IssueResult = {
  ok: boolean;
  /** Nota transmitida e ainda sem resposta da prefeitura (nao e erro). */
  awaiting?: boolean;
  /** Em que passo parou: geracao da nota no Bling ou envio a prefeitura. */
  stage: "geracao" | "envio" | "concluido";
  message: string;
  candidate: IssueCandidate;
};

/**
 * Gera (se ainda nao houver) e envia a nota de um aluno. Nunca cria uma
 * segunda nota quando ja existe uma ativa: nesse caso apenas a envia.
 */
export async function issueAndSendForUser(
  uid: string,
  options: { includeSaleDate?: boolean } = {}
): Promise<IssueResult> {
  let student = await loadStudent(uid);
  if (!student.exists) throw new Error("Aluno não encontrado.");
  if (!isBillableEntitlement(student.entitlement)) {
    throw new Error("Esta venda está cancelada, reembolsada ou sem pagamento confirmado.");
  }

  const paidSeconds = secondsFromUnknown(student.entitlement.paidAt);
  let invoice = findActiveInvoice(ensureArray<RecordData>(student.billing.invoices), paidSeconds);
  const now = new Date();

  if (!invoice) {
    const before = buildCandidate(uid, student);
    if (before.missing.length > 0) {
      return {
        ok: false,
        stage: "geracao",
        message: `Cadastro incompleto: falta ${before.missing.join(", ")}.`,
        candidate: before,
      };
    }

    const paidDay = paidSeconds ? brasiliaDay(paidSeconds) : null;
    let result: Awaited<ReturnType<typeof generateBlingServiceInvoice>>;
    try {
      result = await generateBlingServiceInvoice({
        uid,
        user: student.user,
        profile: student.profile,
        entitlement: student.entitlement,
        invoiceCode:
          pickString(student.entitlement.invoiceId) ||
          pickString(student.entitlement.lastEventId) ||
          uid,
        amountOverride: before.total,
        issueDate: paidDay,
        descriptionSuffix:
          options.includeSaleDate && paidDay ? `Venda realizada em ${formatBrDay(paidDay)}` : null,
      });
    } catch (error) {
      return {
        ok: false,
        stage: "geracao",
        message: error instanceof Error ? error.message : "Falha ao gerar a nota no Bling.",
        candidate: before,
      };
    }

    if (!result.providerId || !/^\d+$/.test(result.providerId)) {
      return {
        ok: false,
        stage: "geracao",
        message: "O Bling criou a nota mas não devolveu o id. Confira no Bling antes de tentar de novo.",
        candidate: before,
      };
    }

    const invoices = ensureArray<RecordData>(student.billing.invoices);
    const created: RecordData = {
      id: result.providerId,
      createdAt: now,
      service: result.service,
      invoiceNumber: result.invoiceNumber || result.providerId,
      total: result.total ?? before.total,
      status: result.status || "emitida",
      nfseStatus: "pendente",
      nfseCheckedAt: now,
      provider: result.provider,
      providerId: result.providerId,
      link: result.link,
      requestPayload: stripUndefinedDeep(result.requestPayload),
      rawResponse: stripUndefinedDeep(result.rawResponse),
    };

    // Grava antes de enviar: se o envio falhar, a nota criada fica registrada
    // e a proxima tentativa apenas a envia, sem duplicar.
    await adminDb.collection("billing_records").doc(uid).set(
      {
        uid,
        invoices: [...invoices, created],
        movements: [
          ...ensureArray<RecordData>(student.billing.movements),
          {
            id: `mv_${Date.now().toString(36)}`,
            createdAt: now,
            status: "nota_fiscal_emitida_bling",
            comment: `Nota fiscal ${String(created.invoiceNumber)} gerada no Bling pela emissão em lote.`,
          },
        ],
        manualTotal: result.total ?? before.total,
        updatedAt: now,
      },
      { merge: true }
    );
    invoice = created;
  } else {
    // Nota ja existente: confirma a situacao antes de reenviar.
    try {
      const readStatus = await createBlingNfseStatusReader();
      const snapshot = await readStatus(invoiceBlingId(invoice));
      await applyInvoicePatches(uid, new Map([[pickString(invoice.id), snapshotPatch(snapshot, now)]]));
      if (snapshot.nfseStatus !== "pendente") {
        student = await loadStudent(uid);
        const candidate = buildCandidate(uid, student);
        const authorized = snapshot.nfseStatus === "autorizada";
        return {
          ok: authorized,
          stage: authorized ? "concluido" : "envio",
          message: authorized
            ? "A nota já estava autorizada."
            : snapshot.nfseStatus === "nao_encontrada"
              ? "A nota não existe mais no Bling. Tente de novo para gerar outra."
              : `Situação da nota no Bling: ${snapshot.nfseStatus}.`,
          candidate,
        };
      }
    } catch {
      // Sem conseguir consultar, segue para o envio; o Bling recusa se nao couber.
    }
  }

  const invoiceId = pickString(invoice.id);
  let message: string;
  let ok = false;
  let awaiting = false;
  try {
    const sendNfse = await createBlingNfseSender();
    const snapshot = await sendNfse(invoiceBlingId(invoice));
    await applyInvoicePatches(uid, new Map([[invoiceId, snapshotPatch(snapshot, new Date())]]));
    ok = snapshot.nfseStatus === "autorizada";
    awaiting = !ok;
    message = ok
      ? `NFS-e ${snapshot.nfseNumber ?? ""} autorizada.`.replace("  ", " ")
      : "Nota enviada, aguardando retorno da prefeitura. Consulte a situação em alguns minutos.";
  } catch (error) {
    message = error instanceof Error ? error.message : "Falha ao enviar a nota.";
    await applyInvoicePatches(
      uid,
      new Map([[invoiceId, { nfseCheckedAt: new Date(), nfseError: message.slice(0, 300) }]])
    );
  }

  student = await loadStudent(uid);
  return {
    ok,
    awaiting,
    stage: ok ? "concluido" : "envio",
    message,
    candidate: buildCandidate(uid, student),
  };
}
