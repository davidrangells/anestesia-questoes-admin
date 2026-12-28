"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AdminShell from "@/components/AdminShell";
import { Button, buttonStyles } from "@/components/ui/Button";
import { api } from "@/lib/apiClient";
import { NfseStatusBadge } from "@/components/admin/NfseStatusBadge";

type Candidate = {
  uid: string;
  aluno: string;
  email: string;
  total: number | null;
  paidDate: string;
  nfseStatus: string | null;
  nfseNumber: string | null;
  nfseError: string | null;
  missing: string[];
  action: "gerar" | "enviar" | "nenhuma" | "bloqueada";
};

type IssueResult = {
  ok: boolean;
  awaiting?: boolean;
  stage: string;
  message: string;
  candidate: Candidate;
};

type RowState = { tone: "ok" | "wait" | "error" | "running"; message: string };

function formatMoney(value: number | null) {
  if (value == null) return "—";
  return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(value);
}

function formatDay(day: string) {
  if (!day) return "—";
  const [year, month, date] = day.split("-");
  return `${date}/${month}/${year}`;
}

function brasiliaToday() {
  return new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function firstDayOfPreviousMonth() {
  const today = brasiliaToday();
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  return `${prevYear}-${String(prevMonth).padStart(2, "0")}-01`;
}

const TONE_CLASS: Record<RowState["tone"], string> = {
  ok: "text-emerald-700",
  wait: "text-amber-700",
  error: "text-rose-700",
  running: "text-slate-500",
};

export default function EmissaoLotePage() {
  const [from, setFrom] = useState(firstDayOfPreviousMonth);
  const [to, setTo] = useState(brasiliaToday);
  const [items, setItems] = useState<Candidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [includeSaleDate, setIncludeSaleDate] = useState(true);
  const [rowState, setRowState] = useState<Record<string, RowState>>({});
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const stopRef = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = await api.get<{ items?: Candidate[] }>(
        `/api/admin/faturas/lote?from=${from}&to=${to}`
      );
      setItems(data.items ?? []);
      setRowState({});
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : "Erro ao carregar as vendas.");
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => {
    void load();
  }, [load]);

  const ready = useMemo(
    () => items.filter((item) => item.action === "gerar" || item.action === "enviar"),
    [items]
  );
  const blocked = useMemo(() => items.filter((item) => item.action === "bloqueada"), [items]);
  const done = useMemo(() => items.filter((item) => item.action === "nenhuma"), [items]);
  const readyTotal = ready.reduce((sum, item) => sum + (item.total ?? 0), 0);

  const issueOne = useCallback(
    async (uid: string) => {
      setRowState((prev) => ({ ...prev, [uid]: { tone: "running", message: "Emitindo…" } }));
      try {
        const data = await api.post<{ result: IssueResult }>("/api/admin/faturas/lote", {
          uid,
          includeSaleDate,
        });
        const result = data.result;
        setItems((prev) => prev.map((item) => (item.uid === uid ? result.candidate : item)));
        setRowState((prev) => ({
          ...prev,
          [uid]: {
            tone: result.ok ? "ok" : result.awaiting ? "wait" : "error",
            message: result.message,
          },
        }));
        return result.ok || Boolean(result.awaiting);
      } catch (error) {
        setRowState((prev) => ({
          ...prev,
          [uid]: {
            tone: "error",
            message: error instanceof Error ? error.message : "Erro ao emitir a nota.",
          },
        }));
        return false;
      }
    },
    [includeSaleDate]
  );

  const issueAll = async () => {
    const queue = ready.map((item) => item.uid);
    if (queue.length === 0) return;
    const confirmed = window.confirm(
      `Emitir ${queue.length} nota(s) fiscais agora, no total de ${formatMoney(readyTotal)}?\n\n` +
        "Cada nota é criada no Bling e enviada à prefeitura. Nota autorizada só pode ser desfeita por cancelamento."
    );
    if (!confirmed) return;

    stopRef.current = false;
    setRunning(true);
    setProgress({ done: 0, total: queue.length });
    for (let index = 0; index < queue.length; index += 1) {
      if (stopRef.current) break;
      await issueOne(queue[index]!);
      setProgress({ done: index + 1, total: queue.length });
      // Folga para o limite de 3 requisições por segundo do Bling.
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    setRunning(false);
  };

  const inputClass =
    "rounded-2xl border border-slate-200 bg-white px-4 py-2.5 text-sm outline-none focus:border-blue-200 focus:ring-2 focus:ring-blue-200";

  return (
    <AdminShell
      title="Emissão de notas em lote"
      subtitle="Vendas pagas no período que ainda não têm NFS-e autorizada. Cada nota é criada no Bling e enviada à prefeitura."
      actions={
        <Link href="/admin/faturas" className={buttonStyles({ variant: "secondary", size: "sm" })}>
          Voltar para faturas
        </Link>
      }
    >
      <div className="rounded-[28px] border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-end gap-4">
          <label className="text-sm font-semibold text-slate-700">
            <span className="mb-1 block">Pagas de</span>
            <input
              type="date"
              value={from}
              max={to}
              disabled={running}
              onChange={(event) => setFrom(event.target.value)}
              className={inputClass}
            />
          </label>
          <label className="text-sm font-semibold text-slate-700">
            <span className="mb-1 block">até</span>
            <input
              type="date"
              value={to}
              min={from}
              disabled={running}
              onChange={(event) => setTo(event.target.value)}
              className={inputClass}
            />
          </label>
          <label className="flex items-center gap-2 pb-2.5 text-sm text-slate-700">
            <input
              type="checkbox"
              checked={includeSaleDate}
              disabled={running}
              onChange={(event) => setIncludeSaleDate(event.target.checked)}
            />
            Incluir a data da venda na descrição do serviço
          </label>
        </div>

        <div className="mt-4 text-sm text-slate-600">
          {loading
            ? "Carregando…"
            : `${items.length} venda(s) paga(s): ${ready.length} pronta(s) para emitir (${formatMoney(readyTotal)}), ${blocked.length} com cadastro incompleto, ${done.length} já autorizada(s).`}
        </div>
        <div className="mt-1 text-xs text-slate-500">
          No padrão nacional a data de emissão é sempre o dia do envio; a data da venda fica registrada só na descrição.
        </div>

        {errorMsg ? (
          <div className="mt-3 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
            {errorMsg}
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button
            variant="primary"
            onClick={issueAll}
            loading={running}
            disabled={loading || ready.length === 0}
          >
            {`Emitir todas as prontas (${ready.length})`}
          </Button>
          {running ? (
            <Button
              variant="secondary"
              onClick={() => {
                stopRef.current = true;
              }}
            >
              Parar após a nota atual
            </Button>
          ) : null}
          {progress ? (
            <span className="text-sm text-slate-600">
              {progress.done} de {progress.total} processada(s)
            </span>
          ) : null}
        </div>
      </div>

      <div className="mt-5 overflow-hidden rounded-[28px] border border-slate-200 bg-white shadow-sm">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-sm">
            <thead className="border-b bg-slate-100/80 text-xs font-bold uppercase tracking-[0.2em] text-slate-500">
              <tr>
                <th className="px-5 py-3 text-left">Aluno</th>
                <th className="px-5 py-3 text-left">Pago em</th>
                <th className="px-5 py-3 text-left">Valor</th>
                <th className="px-5 py-3 text-left">Situação</th>
                <th className="px-5 py-3 text-right">Ações</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {!loading && items.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-5 py-10 text-center text-sm text-slate-500">
                    Nenhuma venda paga neste período.
                  </td>
                </tr>
              ) : null}

              {items.map((item) => {
                const state = rowState[item.uid];
                return (
                  <tr key={item.uid} className="align-top hover:bg-slate-50/70">
                    <td className="px-5 py-4">
                      <div className="font-semibold text-slate-800">{item.aluno}</div>
                      <div className="mt-1 text-xs text-slate-500">{item.email}</div>
                    </td>
                    <td className="px-5 py-4 text-slate-600">{formatDay(item.paidDate)}</td>
                    <td className="px-5 py-4 font-semibold text-slate-800">{formatMoney(item.total)}</td>
                    <td className="px-5 py-4">
                      {item.action === "bloqueada" ? (
                        <span className="text-rose-700">Falta no cadastro: {item.missing.join(", ")}</span>
                      ) : item.nfseStatus ? (
                        <NfseStatusBadge status={item.nfseStatus} />
                      ) : (
                        <span className="text-slate-500">Sem nota</span>
                      )}
                      {item.nfseNumber ? (
                        <div className="mt-1 text-xs text-slate-500">NFS-e {item.nfseNumber}</div>
                      ) : null}
                      {state ? (
                        <div className={`mt-1 max-w-[420px] text-xs ${TONE_CLASS[state.tone]}`}>
                          {state.message}
                        </div>
                      ) : item.nfseError ? (
                        <div className="mt-1 max-w-[420px] text-xs text-rose-700">{item.nfseError}</div>
                      ) : null}
                    </td>
                    <td className="px-5 py-4 text-right">
                      <div className="flex justify-end gap-2">
                        {item.action === "gerar" || item.action === "enviar" ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={running || state?.tone === "running"}
                            onClick={() => void issueOne(item.uid)}
                          >
                            {item.action === "gerar" ? "Emitir" : "Enviar"}
                          </Button>
                        ) : null}
                        <Link
                          href={
                            item.action === "bloqueada"
                              ? `/admin/alunos/${item.uid}`
                              : `/admin/assinaturas/${item.uid}/fatura`
                          }
                          className={buttonStyles({ variant: "ghost", size: "sm" })}
                        >
                          {item.action === "bloqueada" ? "Completar cadastro" : "Abrir"}
                        </Link>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </AdminShell>
  );
}
