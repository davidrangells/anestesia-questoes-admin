export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Cada chamada gera e envia a nota de um aluno (contato, nota, envio e releitura no Bling).
export const maxDuration = 60;

import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/adminRoute";
import { issueAndSendForUser, listIssueCandidates } from "@/lib/nfseIssue";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Vendas pagas no periodo, com a situacao da nota e o que falta no cadastro. */
export async function GET(req: NextRequest) {
  const authCheck = await requireAdmin(req);
  if ("error" in authCheck) return authCheck.error;

  const from = req.nextUrl.searchParams.get("from") ?? "";
  const to = req.nextUrl.searchParams.get("to") ?? "";
  if (!DAY.test(from) || !DAY.test(to)) {
    return NextResponse.json({ ok: false, error: "Informe o período (de / até)." }, { status: 400 });
  }

  try {
    const items = await listIssueCandidates(from, to);
    return NextResponse.json({ ok: true, items }, { status: 200 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Erro ao listar as vendas.";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}

/** Gera (se preciso) e envia a nota de um aluno. A tela chama uma vez por aluno. */
export async function POST(req: NextRequest) {
  const authCheck = await requireAdmin(req);
  if ("error" in authCheck) return authCheck.error;

  try {
    const body = (await req.json()) as Record<string, unknown>;
    const uid = typeof body.uid === "string" ? body.uid.trim() : "";
    if (!uid) {
      return NextResponse.json({ ok: false, error: "Aluno não informado." }, { status: 400 });
    }

    const result = await issueAndSendForUser(uid, { includeSaleDate: body.includeSaleDate === true });
    // `ok` do envelope indica que a chamada funcionou; o desfecho da nota vai em `result`.
    return NextResponse.json({ ok: true, result }, { status: 200 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Erro ao emitir a nota.";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
