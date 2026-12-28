import { adminDb } from "@/lib/firebaseAdmin";

type RecordData = Record<string, unknown>;

export type BlingSettings = {
  enabled: boolean;
  apiBaseUrl: string;
  contactsEndpointPath: string;
  nfseEndpointPath: string;
  serviceCode: string;
  serviceDescription: string;
  serviceNature: string;
  serviceListItem: string;
  cnae: string;
  series: string;
  issRate: number | null;
  defaultComment: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch ms em que o access token expira (null = desconhecido). */
  accessTokenExpiresAt: number | null;
  autoCreateContact: boolean;
  updatedAt?: unknown;
  updatedBy?: string | null;
};

type BlingInvoiceInput = {
  uid: string;
  user: RecordData;
  profile: RecordData;
  entitlement: RecordData;
  invoiceCode: string;
  amountOverride?: number | null;
  /** Data de emissao desejada (YYYY-MM-DD, Brasilia). Padrao: hoje. */
  issueDate?: string | null;
  /** Texto somado a descricao do servico (ex.: "Venda realizada em 27/11/2026"). */
  descriptionSuffix?: string | null;
};

type BlingInvoiceResult = {
  provider: "bling";
  providerId: string | null;
  invoiceNumber: string | null;
  status: string;
  link: string | null;
  total: number | null;
  service: string;
  requestPayload: RecordData;
  rawResponse: unknown;
};

const SETTINGS_DOC = adminDb.collection("system_settings").doc("bling");
const DEFAULT_API_BASE = "https://api.bling.com.br";
const DEFAULT_CONTACTS_PATH = "/Api/v3/contatos";
const DEFAULT_CALLBACK_PATH = "/api/admin/configuracoes/bling/oauth/callback";

function pickString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

/** Identificador que pode chegar como numero (id do Bling) ou texto. */
function pickId(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return pickString(value);
}

function pickNumber(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value.replace(",", ".").trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function onlyDigits(value: string) {
  return value.replace(/\D+/g, "");
}

/**
 * Normaliza telefone para o formato aceito pelo Bling.
 * - Remove tudo que nao for digito
 * - Remove o "55" do codigo do pais se sobrar mais de 11 digitos
 * - Aceita 10 (fixo) ou 11 (celular) digitos
 * - Retorna formato "(DD) XXXXX-XXXX" / "(DD) XXXX-XXXX"
 * - Retorna undefined se nao for valido (assim o campo eh omitido no payload)
 */
function normalizePhoneForBling(raw: string): string | undefined {
  let digits = onlyDigits(raw);
  if (!digits) return undefined;

  // Remove +55 do codigo do pais quando aplicavel
  if (digits.length === 13 && digits.startsWith("55")) digits = digits.slice(2);
  if (digits.length === 12 && digits.startsWith("55")) digits = digits.slice(2);

  // Telefone fixo (10 digitos) ou celular (11 digitos)
  if (digits.length !== 10 && digits.length !== 11) return undefined;

  const ddd = digits.slice(0, 2);
  const numero = digits.slice(2);
  if (numero.length === 9) {
    return `(${ddd}) ${numero.slice(0, 5)}-${numero.slice(5)}`;
  }
  return `(${ddd}) ${numero.slice(0, 4)}-${numero.slice(4)}`;
}

function pickFirstValidPhone(...candidates: string[]): string | undefined {
  for (const c of candidates) {
    const normalized = normalizePhoneForBling(c);
    if (normalized) return normalized;
  }
  return undefined;
}

function formatDateOnly(date: Date) {
  // Dia em Brasilia (UTC-3). toISOString() puro virava "amanha" apos as 21h.
  return new Date(date.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Valida YYYY-MM-DD, data real e nao futura. Retorna null se invalida. */
export function normalizeIssueDate(value: unknown) {
  const raw = pickString(value);
  if (!raw) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const parsed = new Date(`${raw}T12:00:00-03:00`);
  if (Number.isNaN(parsed.getTime()) || formatDateOnly(parsed) !== raw) return null;
  if (raw > formatDateOnly(new Date())) return null;
  return raw;
}

const STATE_TO_UF: Record<string, string> = {
  acre: "AC",
  alagoas: "AL",
  amapa: "AP",
  amazonas: "AM",
  bahia: "BA",
  ceara: "CE",
  "distrito federal": "DF",
  "espirito santo": "ES",
  goias: "GO",
  maranhao: "MA",
  "mato grosso": "MT",
  "mato grosso do sul": "MS",
  "minas gerais": "MG",
  para: "PA",
  paraiba: "PB",
  parana: "PR",
  pernambuco: "PE",
  piaui: "PI",
  "rio de janeiro": "RJ",
  "rio grande do norte": "RN",
  "rio grande do sul": "RS",
  rondonia: "RO",
  roraima: "RR",
  "santa catarina": "SC",
  "sao paulo": "SP",
  sergipe: "SE",
  tocantins: "TO",
};

function normalizeText(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function toUf(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  return STATE_TO_UF[normalizeText(trimmed)] || trimmed.toUpperCase().slice(0, 2);
}

function normalizeBool(value: unknown, fallback = false) {
  return typeof value === "boolean" ? value : fallback;
}

function normalizePath(value: string, fallback = "") {
  const path = value.trim();
  if (!path) return fallback;
  return path.startsWith("/") ? path : `/${path}`;
}

function joinUrl(base: string, path: string) {
  return `${base.replace(/\/+$/, "")}${normalizePath(path)}`;
}

function requiredEnv(name: string) {
  const value = pickString(process.env[name]);
  if (!value) {
    throw new Error(`Missing env var: ${name}`);
  }
  return value;
}

function getAddressSource(profile: RecordData, user: RecordData, entitlement: RecordData) {
  const profileAddress =
    typeof profile.address === "object" && profile.address !== null
      ? (profile.address as RecordData)
      : {};
  const userAddress =
    typeof user.address === "object" && user.address !== null
      ? (user.address as RecordData)
      : {};
  const entAddress =
    typeof entitlement.address === "object" && entitlement.address !== null
      ? (entitlement.address as RecordData)
      : {};

  const merged = {
    street:
      pickString(profileAddress.street) ||
      pickString((profile as RecordData).street) ||
      pickString(userAddress.street) ||
      pickString(entAddress.street),
    number:
      pickString(profileAddress.number) ||
      pickString((profile as RecordData).number) ||
      pickString(userAddress.number) ||
      pickString(entAddress.number),
    complement:
      pickString(profileAddress.complement) ||
      pickString((profile as RecordData).complement) ||
      pickString(userAddress.complement) ||
      pickString(entAddress.complement),
    neighborhood:
      pickString(profileAddress.neighborhood) ||
      pickString((profile as RecordData).neighborhood) ||
      pickString(userAddress.neighborhood) ||
      pickString(entAddress.neighborhood),
    city:
      pickString(profileAddress.city) ||
      pickString((profile as RecordData).city) ||
      pickString(userAddress.city) ||
      pickString(entAddress.city),
    state:
      pickString(profileAddress.state) ||
      pickString((profile as RecordData).state) ||
      pickString(userAddress.state) ||
      pickString(entAddress.state),
    zipCode:
      pickString(profileAddress.zipCode) ||
      pickString((profile as RecordData).zipCode) ||
      pickString(userAddress.zipCode) ||
      pickString(entAddress.zipCode),
    country:
      pickString(profileAddress.country) ||
      pickString((profile as RecordData).country) ||
      pickString(userAddress.country) ||
      pickString(entAddress.country) ||
      "Brasil",
  };

  return merged;
}

function ensureRequiredAddress(address: ReturnType<typeof getAddressSource>) {
  if (!address.street || !address.city || !address.state || !address.zipCode) {
    throw new Error(
      "Endereço incompleto para emitir a nota. Preencha rua, cidade, estado e CEP no cadastro do aluno."
    );
  }
}

function validateContactPayload(payload: RecordData) {
  const nome = pickString(payload.nome);
  const tipo = pickString(payload.tipo).toUpperCase();
  const numeroDocumento = onlyDigits(pickString(payload.numeroDocumento));
  const email = pickString(payload.email);
  const endereco = typeof payload.endereco === "object" && payload.endereco !== null
    ? (payload.endereco as RecordData)
    : {};
  const geral =
    typeof endereco.geral === "object" && endereco.geral !== null
      ? (endereco.geral as RecordData)
      : {};
  const cep = onlyDigits(pickString(geral.cep));
  const uf = pickString(geral.uf).toUpperCase();
  const cidade = pickString(geral.municipio);
  const rua = pickString(geral.endereco);

  if (!nome) {
    throw new Error("Contato do Bling sem nome. Preencha o nome do aluno.");
  }

  if (tipo !== "F" && tipo !== "J") {
    throw new Error("Tipo de contato inválido para o Bling. Use pessoa física ou jurídica.");
  }

  if (tipo === "F" && numeroDocumento.length !== 11) {
    throw new Error("CPF inválido para o Bling. O contato precisa de 11 dígitos.");
  }

  if (tipo === "J" && numeroDocumento.length !== 14) {
    throw new Error("CNPJ inválido para o Bling. O contato precisa de 14 dígitos.");
  }

  const telefone = pickString(payload.telefone);
  const celular = pickString(payload.celular);
  if (!telefone && !celular) {
    throw new Error(
      "Telefone do aluno ausente ou em formato invalido. Cadastre um telefone valido (10 ou 11 digitos) antes de emitir a nota."
    );
  }

  if (!email && !numeroDocumento) {
    throw new Error("Contato do Bling sem identificador. Informe CPF/CNPJ ou e-mail.");
  }

  if (!rua || !cidade || !uf || cep.length !== 8) {
    throw new Error(
      "Endereço inválido para o contato no Bling. Verifique rua, cidade, UF e CEP com 8 dígitos."
    );
  }
}

async function readSettingsDoc() {
  const snap = await SETTINGS_DOC.get();
  const data = snap.exists ? (snap.data() as RecordData) : {};

  return {
    enabled: normalizeBool(data.enabled, false),
    apiBaseUrl: pickString(data.apiBaseUrl) || DEFAULT_API_BASE,
    contactsEndpointPath:
      normalizePath(pickString(data.contactsEndpointPath), DEFAULT_CONTACTS_PATH) ||
      DEFAULT_CONTACTS_PATH,
    nfseEndpointPath: normalizePath(pickString(data.nfseEndpointPath), ""),
    serviceCode: pickString(data.serviceCode),
    serviceDescription: pickString(data.serviceDescription),
    serviceNature: pickString(data.serviceNature),
    serviceListItem: pickString(data.serviceListItem),
    cnae: pickString(data.cnae),
    series: pickString(data.series),
    issRate: pickNumber(data.issRate),
    defaultComment: pickString(data.defaultComment),
    accessToken: pickString(data.accessToken) || pickString(process.env.BLING_ACCESS_TOKEN),
    refreshToken: pickString(data.refreshToken) || pickString(process.env.BLING_REFRESH_TOKEN),
    accessTokenExpiresAt: pickNumber(data.accessTokenExpiresAt),
    autoCreateContact: normalizeBool(data.autoCreateContact, false),
    updatedAt: data.updatedAt ?? null,
    updatedBy: pickString(data.updatedBy) || null,
  } satisfies BlingSettings;
}

export async function getBlingSettingsSummary() {
  const settings = await readSettingsDoc();
  return {
    ...settings,
    accessToken: "",
    refreshToken: "",
    hasAccessToken: Boolean(settings.accessToken),
    hasRefreshToken: Boolean(settings.refreshToken),
    hasClientCredentials: Boolean(
      pickString(process.env.BLING_CLIENT_ID) && pickString(process.env.BLING_CLIENT_SECRET)
    ),
  };
}

export async function updateBlingSettings(
  input: Partial<Omit<BlingSettings, "issRate" | "accessTokenExpiresAt">> & {
    issRate?: unknown;
    accessToken?: string;
    refreshToken?: string;
    /** Segundos de validade do access token (resposta do OAuth). */
    accessTokenExpiresIn?: number | null;
  },
  adminUid: string
) {
  const current = await readSettingsDoc();
  const has = (key: string) => Object.prototype.hasOwnProperty.call(input, key);

  const payload: RecordData = {
    enabled: has("enabled") ? normalizeBool(input.enabled, false) : current.enabled,
    apiBaseUrl: has("apiBaseUrl")
      ? pickString(input.apiBaseUrl) || DEFAULT_API_BASE
      : current.apiBaseUrl,
    contactsEndpointPath: has("contactsEndpointPath")
      ? normalizePath(pickString(input.contactsEndpointPath), DEFAULT_CONTACTS_PATH) ||
        DEFAULT_CONTACTS_PATH
      : current.contactsEndpointPath,
    nfseEndpointPath: has("nfseEndpointPath")
      ? normalizePath(pickString(input.nfseEndpointPath), "")
      : current.nfseEndpointPath,
    serviceCode: has("serviceCode") ? pickString(input.serviceCode) : current.serviceCode,
    serviceDescription: has("serviceDescription")
      ? pickString(input.serviceDescription)
      : current.serviceDescription,
    serviceNature: has("serviceNature")
      ? pickString(input.serviceNature)
      : current.serviceNature,
    serviceListItem: has("serviceListItem")
      ? pickString(input.serviceListItem)
      : current.serviceListItem,
    cnae: has("cnae") ? pickString(input.cnae) : current.cnae,
    series: has("series") ? pickString(input.series) : current.series,
    issRate: has("issRate") ? pickNumber(input.issRate) : current.issRate,
    defaultComment: has("defaultComment")
      ? pickString(input.defaultComment)
      : current.defaultComment,
    autoCreateContact: has("autoCreateContact")
      ? normalizeBool(input.autoCreateContact, false)
      : current.autoCreateContact,
    updatedAt: new Date(),
    updatedBy: adminUid,
  };

  const nextAccessToken = pickString(input.accessToken);
  const nextRefreshToken = pickString(input.refreshToken);

  // Um token real do Bling tem 40 caracteres (opaco) ou 1.500+ (JWT). Valores
  // curtos sao quase sempre o gerenciador de senhas do navegador preenchendo o
  // campo sozinho — gravar isso derruba a integracao.
  for (const [label, value] of [["access token", nextAccessToken], ["refresh token", nextRefreshToken]] as const) {
    if (value && (value.length < 30 || /\s/.test(value))) {
      throw new Error(
        `O ${label} informado não parece um token do Bling (${value.length} caracteres). ` +
          "Deixe o campo vazio e use “Autorizar no Bling”."
      );
    }
  }

  if (nextAccessToken) {
    payload.accessToken = nextAccessToken;
    const expiresIn = pickNumber(input.accessTokenExpiresIn);
    // Sem validade conhecida (token colado a mao): null forca a checagem por 401.
    payload.accessTokenExpiresAt = expiresIn ? Date.now() + expiresIn * 1000 : null;
  }
  if (nextRefreshToken) payload.refreshToken = nextRefreshToken;

  await SETTINGS_DOC.set(payload, { merge: true });
}

/** Margem para renovar antes de o access token vencer. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

function accessTokenLooksFresh(settings: BlingSettings) {
  return Boolean(
    settings.accessToken &&
      settings.accessTokenExpiresAt &&
      settings.accessTokenExpiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS
  );
}

/**
 * Renova o access token e ATUALIZA `settings` no lugar.
 *
 * O Bling rotaciona o refresh token a cada renovacao: o antigo deixa de valer.
 * Por isso (1) partimos sempre do refresh token mais recente gravado no banco,
 * nunca de uma copia em memoria, e (2) o objeto recebido e mutado, para que as
 * proximas chamadas da mesma emissao (contato, depois NFS-e) usem o token novo
 * em vez de tentar renovar de novo com o refresh token ja consumido — o que
 * devolvia `invalid_grant`.
 */
async function refreshBlingAccessToken(settings: BlingSettings) {
  const clientId = pickString(process.env.BLING_CLIENT_ID);
  const clientSecret = pickString(process.env.BLING_CLIENT_SECRET);

  // Outra requisicao pode ter renovado nesse meio-tempo: adota o que esta salvo.
  const stored = await readSettingsDoc();
  if (stored.refreshToken && stored.refreshToken !== settings.refreshToken && accessTokenLooksFresh(stored)) {
    settings.accessToken = stored.accessToken;
    settings.refreshToken = stored.refreshToken;
    settings.accessTokenExpiresAt = stored.accessTokenExpiresAt;
    return settings;
  }
  const currentRefreshToken = stored.refreshToken || settings.refreshToken;

  if (!currentRefreshToken || !clientId || !clientSecret) {
    throw new Error(
      "Acesso ao Bling expirado. Configure BLING_CLIENT_ID/BLING_CLIENT_SECRET e reconecte em Configurações → Bling."
    );
  }

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: currentRefreshToken,
  });

  const res = await fetch("https://www.bling.com.br/Api/v3/oauth/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "enable-jwt": "1",
    },
    body,
  });

  const data = (await res.json().catch(() => ({}))) as RecordData;

  if (!res.ok) {
    const code = typeof data.error === "string" ? data.error : "";
    if (code === "invalid_grant") {
      // Refresh token vencido (30 dias sem uso) ou revogado: so reautorizando.
      throw new Error(
        "A conexão com o Bling expirou. Abra Configurações → Bling e clique em “Autorizar no Bling” para reconectar."
      );
    }
    const msg =
      pickString(data.error_description) ||
      pickString(data.error) ||
      extractBlingError(data) ||
      "Falha ao renovar o token do Bling.";
    throw new Error(msg);
  }

  const accessToken = pickString(data.access_token);
  const refreshToken = pickString(data.refresh_token) || currentRefreshToken;

  if (!accessToken) {
    throw new Error("O Bling não retornou um access token válido.");
  }

  const expiresIn = pickNumber(data.expires_in);
  const accessTokenExpiresAt = expiresIn ? Date.now() + expiresIn * 1000 : null;

  await SETTINGS_DOC.set(
    { accessToken, refreshToken, accessTokenExpiresAt, tokenRefreshedAt: new Date() },
    { merge: true }
  );

  settings.accessToken = accessToken;
  settings.refreshToken = refreshToken;
  settings.accessTokenExpiresAt = accessTokenExpiresAt;
  return settings;
}

/**
 * Renova o token uma vez por dia (chamado pela manutencao diaria). O refresh
 * token do Bling vence apos 30 dias sem uso; sem isso, um mes sem emitir nota
 * derrubava a integracao e exigia reautorizacao manual.
 */
export async function keepBlingTokenAlive() {
  const settings = await readSettingsDoc();
  if (!settings.enabled) return { ok: true, skipped: "integracao desativada" };
  if (!settings.refreshToken) return { ok: false, error: "sem refresh token — reconectar o Bling" };
  try {
    await refreshBlingAccessToken(settings);
    return { ok: true, expiresAt: settings.accessTokenExpiresAt };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "falha ao renovar" };
  }
}

export function resolveBlingRedirectUri(origin: string) {
  const envRedirect = pickString(process.env.BLING_REDIRECT_URI);
  if (envRedirect) return envRedirect;
  return `${origin.replace(/\/+$/, "")}${DEFAULT_CALLBACK_PATH}`;
}

export function buildBlingAuthorizeUrl(origin: string, state: string) {
  const clientId = requiredEnv("BLING_CLIENT_ID");
  const redirectUri = resolveBlingRedirectUri(origin);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
  });

  return `https://www.bling.com.br/Api/v3/oauth/authorize?${params.toString()}`;
}

export async function exchangeBlingAuthorizationCode(code: string, origin: string) {
  const clientId = requiredEnv("BLING_CLIENT_ID");
  const clientSecret = requiredEnv("BLING_CLIENT_SECRET");
  const redirectUri = resolveBlingRedirectUri(origin);
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });

  const res = await fetch("https://www.bling.com.br/Api/v3/oauth/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "enable-jwt": "1",
    },
    body,
  });

  const data = (await res.json().catch(() => ({}))) as RecordData;

  if (!res.ok) {
    const msg =
      pickString(data.error_description) || pickString(data.error) || "Falha ao autorizar o app do Bling.";
    throw new Error(msg);
  }

  const accessToken = pickString(data.access_token);
  const refreshToken = pickString(data.refresh_token);

  if (!accessToken || !refreshToken) {
    throw new Error("O Bling não retornou access token e refresh token válidos.");
  }

  return {
    accessToken,
    refreshToken,
    expiresIn: pickNumber(data.expires_in),
    scope: pickString(data.scope),
  };
}

function extractBlingError(data: unknown) {
  if (!data || typeof data !== "object") return "";
  const obj = data as RecordData;
  const nestedError =
    typeof obj.error === "object" && obj.error !== null ? (obj.error as RecordData) : null;
  const nestedData =
    typeof obj.data === "object" && obj.data !== null ? (obj.data as RecordData) : null;
  const nestedErrors =
    typeof obj.errors === "object" && obj.errors !== null ? (obj.errors as RecordData) : null;
  const nestedErros =
    typeof obj.erros === "object" && obj.erros !== null ? (obj.erros as RecordData) : null;

  const flattenItems = (value: unknown): string[] => {
    if (!value) return [];
    if (typeof value === "string") {
      const text = pickString(value);
      return text ? [text] : [];
    }
    if (Array.isArray(value)) {
      return value.flatMap((item) => flattenItems(item));
    }
    if (typeof value === "object") {
      const record = value as RecordData;
      const direct =
        pickString(record.message) ||
        pickString(record.descricao) ||
        pickString(record.description) ||
        pickString(record.erro) ||
        pickString(record.detail) ||
        pickString(record.field);
      const nested = Object.values(record).flatMap((item) => flattenItems(item));
      return [direct, ...nested].filter(Boolean);
    }
    return [];
  };

  const objectSummary = (() => {
    try {
      const slim = JSON.stringify(data);
      return slim.length > 320 ? `${slim.slice(0, 317)}...` : slim;
    } catch {
      return "";
    }
  })();

  const arrayErrors = Array.isArray(obj.errors) ? flattenItems(obj.errors).join(" | ") : "";
  const objectErrors = flattenItems(nestedErrors).join(" | ");
  const objectErros = flattenItems(nestedErros).join(" | ");
  const nestedDataErrors = flattenItems(nestedData?.errors).join(" | ");
  const nestedDataErros = flattenItems(nestedData?.erros).join(" | ");

  const baseMessage =
    pickString(obj.message) ||
    pickString(nestedError?.message) ||
    pickString(nestedError?.description) ||
    (typeof obj.error === "string" ? pickString(obj.error) : "") ||
    pickString(nestedData?.message) ||
    pickString(nestedData?.descricao) ||
    pickString(obj.description) ||
    arrayErrors ||
    objectErrors ||
    objectErros ||
    nestedDataErrors ||
    nestedDataErros;

  const genericMessages = new Set([
    "não foi possível salvar a nota de serviço",
    "não foi possível emitir a nota de serviço",
    "o bling recusou a requisição.",
    "bad request",
  ]);
  const normalizedBase = baseMessage.toLowerCase();
  const detailPool = [
    arrayErrors,
    objectErrors,
    objectErros,
    nestedDataErrors,
    nestedDataErros,
  ]
    .filter(Boolean)
    .join(" | ");

  // O motivo real costuma vir em error.description / error.fields (rejeicao
  // da prefeitura); so a mensagem de topo ("Não foi possível emitir...") nao diz nada.
  const errorDetails = Array.from(
    new Set(
      flattenItems(nestedError).filter(
        (item) => item && item.toLowerCase() !== normalizedBase
      )
    )
  ).join(" | ");

  if (baseMessage && errorDetails) {
    const combined = `${baseMessage} | ${errorDetails}`;
    return combined.length > 900 ? `${combined.slice(0, 897)}...` : combined;
  }

  if (baseMessage && !genericMessages.has(normalizedBase)) {
    return baseMessage;
  }

  if (baseMessage && detailPool) {
    return `${baseMessage} | ${detailPool}`;
  }

  return baseMessage || objectSummary;
}

async function blingRequest(
  settings: BlingSettings,
  path: string,
  init: RequestInit
) {
  const attempt = async (token: string) => {
    const res = await fetch(joinUrl(settings.apiBaseUrl, path), {
      ...init,
      headers: {
        Accept: "application/json",
        ...(init.headers ?? {}),
        Authorization: `Bearer ${token}`,
        // Exigido pela migracao do Bling para JWT em todas as requisicoes.
        "enable-jwt": "1",
      },
    });

    const rawText = await res.text().catch(() => "");
    let data: unknown = null;

    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = rawText;
      }
    }

    return { res, data, rawText };
  };

  // `settings` e compartilhado por todas as chamadas da mesma emissao e e
  // atualizado no lugar pela renovacao — ver refreshBlingAccessToken.
  const currentSettings = settings;
  const expired =
    currentSettings.accessTokenExpiresAt !== null && !accessTokenLooksFresh(currentSettings);

  if (!currentSettings.accessToken || expired) {
    await refreshBlingAccessToken(currentSettings);
  }

  let { res, data, rawText } = await attempt(currentSettings.accessToken);

  if (res.status === 401 && currentSettings.refreshToken) {
    await refreshBlingAccessToken(currentSettings);
    ({ res, data, rawText } = await attempt(currentSettings.accessToken));
  }

  // Retry com backoff em rate limit (429) ou erros temporarios do servidor (502/503/504).
  // Bling permite 3 req/s na API v3.
  const RETRYABLE_STATUSES = [429, 502, 503, 504];
  const MAX_RETRIES = 3;
  let retryCount = 0;
  while (RETRYABLE_STATUSES.includes(res.status) && retryCount < MAX_RETRIES) {
    retryCount += 1;
    // Backoff exponencial: 1.5s, 3s, 6s. Respeita Retry-After se enviado.
    const retryAfterHeader = res.headers.get("retry-after");
    const retryAfterSec = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
    const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? retryAfterSec * 1000
      : 1500 * Math.pow(2, retryCount - 1);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    ({ res, data, rawText } = await attempt(currentSettings.accessToken));
  }

  if (!res.ok) {
    const baseMsg = extractBlingError(data) || "";
    const genericMessages = new Set([
      "",
      "Não foi possível salvar a nota de serviço",
      "Não foi possível emitir a Nota de Serviço",
      "O Bling recusou a requisição.",
    ]);
    const textFallback =
      typeof data === "string"
        ? pickString(data)
        : pickString(rawText)
            .replace(/\s+/g, " ")
            .trim();
    const detail =
      textFallback &&
      !genericMessages.has(textFallback) &&
      textFallback.toLowerCase() !== String(baseMsg).toLowerCase()
        ? textFallback
        : "";
    const msg =
      baseMsg && !genericMessages.has(baseMsg)
        ? baseMsg
        : detail
          ? `${baseMsg || "O Bling recusou a requisição."} | ${detail}`
          : `${baseMsg || "O Bling recusou a requisição."} (HTTP ${res.status})`;
    // httpStatus permite a quem chama distinguir "nao encontrado" de falha real.
    throw Object.assign(new Error(msg), { httpStatus: res.status });
  }

  return data;
}

async function syncBlingContactBestEffort(
  settings: BlingSettings,
  path: string,
  payload: RecordData
) {
  try {
    await blingRequest(settings, path, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // Não bloqueia a emissão da nota se o sync de contato falhar.
  }
}

function buildContactPayload(
  input: BlingInvoiceInput,
  address: ReturnType<typeof getAddressSource>
) {
  const customerName =
    pickString(input.profile.name) ||
    pickString(input.user.name) ||
    pickString(input.entitlement.name) ||
    "Aluno";
  const document =
    pickString(input.profile.document) ||
    pickString(input.user.document) ||
    pickString(input.entitlement.document);
  const numericDocument = onlyDigits(document);
  const email = pickString(input.user.email) || pickString(input.entitlement.email);
  const type = numericDocument.length > 11 ? "J" : "F";
  const uf = toUf(address.state);

  ensureRequiredAddress(address);

  const payload = {
    nome: customerName,
    codigo: input.uid,
    situacao: "A",
    tipo: type,
    email,
    emailNotaFiscal: email || undefined,
    numeroDocumento: numericDocument || undefined,
    telefone: pickFirstValidPhone(
      pickString(input.profile.phone),
      pickString(input.profile.cellphone),
      pickString(input.user.phone)
    ),
    celular: pickFirstValidPhone(
      pickString(input.profile.cellphone),
      pickString(input.profile.phone),
      pickString(input.user.phone)
    ),
    indicadorIe: 9,
    endereco: {
      geral: {
        endereco: address.street,
        numero: address.number || "S/N",
        complemento: address.complement,
        bairro: address.neighborhood,
        municipio: address.city,
        uf,
        cep: onlyDigits(address.zipCode),
      },
    },
    pais: address.country ? { nome: address.country } : undefined,
  };

  validateContactPayload(payload);
  return payload;
}

async function findOrCreateBlingContact(
  settings: BlingSettings,
  input: BlingInvoiceInput,
  address: ReturnType<typeof getAddressSource>
) {
  if (!settings.contactsEndpointPath) {
    throw new Error("Configure o endpoint de contatos do Bling em Configurações.");
  }

  const document =
    pickString(input.profile.document) ||
    pickString(input.user.document) ||
    pickString(input.entitlement.document);
  const email = pickString(input.user.email) || pickString(input.entitlement.email);
  const contactPayload = buildContactPayload(input, address);

  const numericDocument = onlyDigits(document);

  if (numericDocument && numericDocument.length !== 11 && numericDocument.length !== 14) {
    throw new Error(
      "CPF/CNPJ inválido para emissão no Bling. Use 11 dígitos (CPF) ou 14 dígitos (CNPJ)."
    );
  }

  if (!numericDocument && !email && !pickString(input.uid)) {
    throw new Error("Dados insuficientes para localizar o contato no Bling.");
  }

  const lookupFirst = async (params: URLSearchParams) => {
    const path = `${settings.contactsEndpointPath}?${params.toString()}`;
    const lookup = (await blingRequest(settings, path, { method: "GET" })) as RecordData;
    return Array.isArray(lookup.data) ? (lookup.data[0] as RecordData | undefined) : undefined;
  };

  const findExistingContact = async () => {
    if (numericDocument) {
      const byDocument = await lookupFirst(new URLSearchParams({ numeroDocumento: numericDocument }));
      if (byDocument) return byDocument;
    }
    if (email) {
      const byEmail = await lookupFirst(new URLSearchParams({ pesquisa: email }));
      if (byEmail) return byEmail;
    }
    const uid = pickString(input.uid);
    if (uid) {
      const byUid = await lookupFirst(new URLSearchParams({ pesquisa: uid }));
      if (byUid) return byUid;
    }
    return undefined;
  };

  const existing = await findExistingContact();
  const existingId = existing ? Number(existing.id) : NaN;

  if (Number.isFinite(existingId) && existingId > 0) {
    const existingContact = existing as RecordData;

    if (settings.autoCreateContact) {
      await syncBlingContactBestEffort(
        settings,
        `${settings.contactsEndpointPath}/${existingId}`,
        contactPayload
      );
    }

    return {
      id: existingId,
      nome: pickString(existingContact.nome) || pickString(contactPayload.nome),
      numeroDocumento: numericDocument || pickString(existingContact.numeroDocumento),
      email: email || pickString(existingContact.email),
      payload: contactPayload,
    };
  }

  const createContact = async (payload: RecordData) => {
    return (await blingRequest(settings, settings.contactsEndpointPath, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    })) as RecordData;
  };

  let created: RecordData;
  try {
    created = await createContact(contactPayload);
  } catch {
    // Alguns ambientes do Bling retornam erro genérico quando o "codigo" já existe.
    // Retry sem "codigo" e fallback para lookup para reduzir falso-negativos.
    const retryPayload: RecordData = { ...contactPayload };
    delete retryPayload.codigo;

    try {
      created = await createContact(retryPayload);
    } catch (retryError) {
      const recovered = await findExistingContact();
      const recoveredId = recovered ? Number(recovered.id) : NaN;
      if (Number.isFinite(recoveredId) && recoveredId > 0) {
        return {
          id: recoveredId,
          nome: pickString(recovered?.nome) || pickString(contactPayload.nome),
          numeroDocumento: numericDocument || pickString(recovered?.numeroDocumento),
          email: email || pickString(recovered?.email),
          payload: contactPayload,
        };
      }

      const message = retryError instanceof Error ? retryError.message : "Não foi possível salvar o contato";
      throw new Error(`Não foi possível salvar o contato no Bling. ${message}`);
    }
  }

  const createdData =
    typeof created.data === "object" && created.data !== null ? (created.data as RecordData) : created;
  const createdId = Number(createdData.id);

  if (!Number.isFinite(createdId) || createdId <= 0) {
    throw new Error("O Bling não retornou um ID válido para o contato.");
  }

  return {
    id: createdId,
    nome: pickString(contactPayload.nome),
    numeroDocumento: numericDocument,
    email,
    payload: contactPayload,
  };
}

function buildInvoicePayload(
  settings: BlingSettings,
  input: BlingInvoiceInput,
  address: ReturnType<typeof getAddressSource>,
  contact: {
    id: number;
    nome: string;
    numeroDocumento: string;
    email: string;
  }
) {
  const total = input.amountOverride ?? pickNumber(input.entitlement.amountPaid);
  const serviceTitle =
    settings.serviceDescription ||
    pickString(input.entitlement.productTitle) ||
    "Assinatura da plataforma";
  const customerName =
    contact.nome ||
    pickString(input.profile.name) ||
    pickString(input.user.name) ||
    pickString(input.entitlement.name) ||
    "Aluno";
  const document = contact.numeroDocumento;

  if (!customerName || !document || total == null) {
    throw new Error(
      "Dados insuficientes para emitir a nota. Verifique nome, documento e valor da fatura."
    );
  }

  if (total <= 0) {
    throw new Error("Informe um valor maior que zero para emitir a nota no Bling.");
  }

  if (!settings.series) {
    throw new Error("Preencha a série da NFS-e em Configurações antes de emitir.");
  }

  ensureRequiredAddress(address);

  const numeroRPS = onlyDigits(input.invoiceCode).slice(0, 20) || String(Date.now()).slice(-12);
  const uf = toUf(address.state);

  return {
    numeroRPS,
    serie: settings.series,
    contato: {
      id: contact.id,
      nome: customerName,
      email: contact.email,
      numeroDocumento: document,
      telefone: pickFirstValidPhone(
        pickString(input.profile.phone),
        pickString(input.profile.cellphone),
        pickString(input.user.phone)
      ),
      ie: undefined,
      im: undefined,
      endereco: {
        endereco: address.street,
        numero: address.number || undefined,
        complemento: address.complement,
        bairro: address.neighborhood,
        municipio: address.city,
        uf,
        cep: address.zipCode,
      },
    },
    data: normalizeIssueDate(input.issueDate) ?? formatDateOnly(new Date()),
    dataEmissao: normalizeIssueDate(input.issueDate) ?? formatDateOnly(new Date()),
    baseCalculo: total,
    reterISS: false,
    servicos: [
      {
        codigo: settings.serviceCode || settings.serviceListItem || "1",
        descricao: pickString(input.descriptionSuffix)
          ? `${serviceTitle} - ${pickString(input.descriptionSuffix)}`
          : serviceTitle,
        valor: total,
      },
    ],
  };
}

function extractInvoiceMeta(data: unknown, total: number | null, fallbackService: string) {
  if (!data || typeof data !== "object") {
    return {
      providerId: null,
      invoiceNumber: null,
      status: "emitida",
      link: null,
      total,
      service: fallbackService,
      rawResponse: data,
    };
  }

  const obj = data as RecordData;
  const nested =
    (typeof obj.data === "object" && obj.data !== null ? (obj.data as RecordData) : null) ||
    (typeof obj.retorno === "object" && obj.retorno !== null ? (obj.retorno as RecordData) : null) ||
    obj;

  // O Bling devolve o id como numero; pickString o descartava e a nota
  // ficava sem vinculo para consulta e envio.
  const providerId =
    pickId(nested.id) ||
    pickString(nested.codigo) ||
    pickString(nested.numeroRecibo) ||
    null;
  const invoiceNumber =
    pickString(nested.numero) ||
    pickString(nested.numeroNota) ||
    pickString(nested.numeroDocumento) ||
    providerId;
  const status =
    pickString(nested.status) || pickString(nested.situacao) || "emitida";
  const link =
    pickString(nested.link) || pickString(nested.url) || pickString(nested.linkPDF) || null;

  return {
    providerId,
    invoiceNumber,
    status,
    link,
    total,
    service: fallbackService,
    rawResponse: data,
  };
}

export async function generateBlingServiceInvoice(
  input: BlingInvoiceInput
): Promise<BlingInvoiceResult> {
  const settings = await readSettingsDoc();

  if (!settings.enabled) {
    throw new Error("A integração com o Bling está desativada em Configurações.");
  }

  if (!settings.nfseEndpointPath) {
    throw new Error(
      "Configure o endpoint de NFS-e do Bling em Configurações antes de gerar a nota."
    );
  }

  const address = getAddressSource(input.profile, input.user, input.entitlement);
  const contact = await findOrCreateBlingContact(settings, input, address);
  const requestPayload = buildInvoicePayload(settings, input, address, contact);
  const rawResponse = await blingRequest(settings, settings.nfseEndpointPath, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(requestPayload),
  });

  const total = input.amountOverride ?? pickNumber(input.entitlement.amountPaid);
  const service = settings.serviceDescription || pickString(input.entitlement.productTitle) || "Assinatura";
  const meta = extractInvoiceMeta(rawResponse, total, service);

  return {
    provider: "bling",
    ...meta,
    requestPayload,
  };
}

/* ------------------------------------------------------------------ */
/* Situacao real da NFS-e                                               */
/* ------------------------------------------------------------------ */

/**
 * Situacao da nota no Bling, que so vira "autorizada" depois que a prefeitura
 * (ou o ambiente nacional) aceita o envio. Criar a nota pela API a deixa
 * "pendente": ela ainda precisa ser transmitida e pode ser rejeitada.
 */
export type NfseStatus = "pendente" | "autorizada" | "cancelada" | "nao_encontrada" | "desconhecido";

export type BlingNfseSnapshot = {
  nfseStatus: NfseStatus;
  /** Valor bruto devolvido pelo Bling, guardado para diagnostico. */
  nfseSituacaoRaw: string;
  /** Numero da NFS-e na prefeitura; vazio enquanto nao autorizada. */
  nfseNumber: string | null;
  nfseLink: string | null;
  nfseIssueDate: string | null;
};

/**
 * Bling API v3: 0 Pendente, 1 Emitida, 2 Disponivel para consulta, 3 Cancelada.
 * Aceita tambem rotulo em texto ou objeto { id, valor }, porque o formato ja
 * variou entre versoes da API.
 */
export function mapBlingNfseSituacao(value: unknown): { status: NfseStatus; raw: string } {
  let candidate: unknown = value;
  if (candidate && typeof candidate === "object") {
    const obj = candidate as RecordData;
    candidate = obj.id ?? obj.valor ?? obj.value ?? obj.nome ?? obj.descricao ?? "";
  }
  const raw = candidate == null ? "" : String(candidate).trim();
  const text = normalizeText(raw);

  if (raw === "0" || text.includes("pendente")) return { status: "pendente", raw };
  if (raw === "3" || text.includes("cancel")) return { status: "cancelada", raw };
  if (
    raw === "1" ||
    raw === "2" ||
    text.includes("emitida") ||
    text.includes("autorizada") ||
    text.includes("disponivel")
  ) {
    return { status: "autorizada", raw };
  }
  return { status: "desconhecido", raw };
}

function snapshotFromBlingResponse(response: unknown): BlingNfseSnapshot {
  const root = (response && typeof response === "object" ? response : {}) as RecordData;
  const data = (root.data && typeof root.data === "object" ? root.data : root) as RecordData;
  const { status, raw } = mapBlingNfseSituacao(data.situacao ?? data.status);
  const number = pickString(data.numero) || null;

  return {
    // Numero de NFS-e preenchido e sinal forte de autorizacao mesmo se o
    // codigo de situacao vier num formato que ainda nao conhecemos.
    nfseStatus: status === "desconhecido" && number ? "autorizada" : status,
    nfseSituacaoRaw: raw,
    nfseNumber: number,
    nfseLink: pickString(data.link) || pickString(data.linkPDF) || pickString(data.url) || null,
    nfseIssueDate: pickString(data.dataEmissao) || null,
  };
}

/**
 * Devolve uma funcao que consulta a situacao de uma nota no Bling. As
 * configuracoes (e o token renovado) sao compartilhadas entre as chamadas,
 * entao um lote inteiro faz no maximo uma renovacao de token.
 */
export async function createBlingNfseStatusReader() {
  const settings = await readSettingsDoc();
  if (!settings.enabled) {
    throw new Error("A integração com o Bling está desativada em Configurações.");
  }
  if (!settings.nfseEndpointPath) {
    throw new Error("Configure o endpoint de NFS-e do Bling em Configurações.");
  }
  const basePath = settings.nfseEndpointPath.replace(/\/+$/, "");

  return async function readNfseStatus(providerId: string): Promise<BlingNfseSnapshot> {
    const id = pickString(providerId);
    if (!/^\d+$/.test(id)) {
      // Notas antigas sem id do Bling (id local "nf_...") nao podem ser consultadas.
      return {
        nfseStatus: "nao_encontrada",
        nfseSituacaoRaw: "",
        nfseNumber: null,
        nfseLink: null,
        nfseIssueDate: null,
      };
    }

    let response: unknown;
    try {
      response = await blingRequest(settings, `${basePath}/${id}`, { method: "GET" });
    } catch (error) {
      if ((error as { httpStatus?: number }).httpStatus === 404) {
        return {
          nfseStatus: "nao_encontrada",
          nfseSituacaoRaw: "404",
          nfseNumber: null,
          nfseLink: null,
          nfseIssueDate: null,
        };
      }
      throw error;
    }

    return snapshotFromBlingResponse(response);
  };
}

/**
 * Devolve uma funcao que transmite uma nota ja criada no Bling para a
 * prefeitura / ambiente nacional (POST {nfse}/{id}/enviar) e le a situacao
 * resultante. Rejeicao da prefeitura chega como erro, com a mensagem do Bling.
 */
export async function createBlingNfseSender() {
  const settings = await readSettingsDoc();
  if (!settings.enabled) {
    throw new Error("A integração com o Bling está desativada em Configurações.");
  }
  if (!settings.nfseEndpointPath) {
    throw new Error("Configure o endpoint de NFS-e do Bling em Configurações.");
  }
  const basePath = settings.nfseEndpointPath.replace(/\/+$/, "");

  return async function sendNfse(providerId: string): Promise<BlingNfseSnapshot> {
    const id = pickId(providerId);
    if (!/^\d+$/.test(id)) {
      throw new Error("Nota sem id do Bling: não é possível enviar.");
    }

    const response = await blingRequest(settings, `${basePath}/${id}/enviar`, { method: "POST" });
    const sent = snapshotFromBlingResponse(response);
    if (sent.nfseStatus === "autorizada") return sent;

    // A autorizacao pode levar alguns segundos; uma releitura evita marcar
    // como pendente uma nota que ja foi aceita.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    try {
      return snapshotFromBlingResponse(
        await blingRequest(settings, `${basePath}/${id}`, { method: "GET" })
      );
    } catch {
      return sent;
    }
  };
}

/** O que falta no cadastro para a nota ser aceita pelo Bling. */
export function describeInvoiceReadiness(profile: RecordData, user: RecordData, entitlement: RecordData) {
  const address = getAddressSource(profile, user, entitlement);
  const missing: string[] = [];
  if (!address.street) missing.push("rua");
  if (!address.city) missing.push("cidade");
  if (!address.state) missing.push("estado");
  if (onlyDigits(address.zipCode).length !== 8) missing.push("CEP");

  const documentDigits = onlyDigits(
    pickString(profile.document) || pickString(user.document) || pickString(entitlement.document)
  );
  if (documentDigits.length !== 11 && documentDigits.length !== 14) missing.push("CPF/CNPJ");

  const phone = pickFirstValidPhone(
    pickString(profile.phone),
    pickString(profile.cellphone),
    pickString(user.phone)
  );
  if (!phone) missing.push("telefone");

  return { missing, addressMissing: missing.some((item) => ["rua", "cidade", "estado", "CEP"].includes(item)) };
}
