import { zonedParts, zonedToDate } from "@flamebot/core";
import { sleep } from "../events.js";

// Клиентский API Pterodactyl 2.0 (ключ ptlc_…) и расширение Rust Server Wiper.
// В 2.0 расширение живёт под /api/client/servers/{server}/extensions/rust-server-wiper:
//   GET  /             — карты, задачи вайпа и часовой пояс панели
//   PUT  /wipes/{id}   — изменить задачу целиком
// Если расширение выключено, все его адреса отвечают 404.

// Пояс по умолчанию, если панель его не прислала: в 1.x задачи хранились по МСК.
export const PTERO_TZ = "Europe/Moscow";

export class PterodactylError extends Error {}

export interface PteroCommand {
  command: string;
  time: unknown;
}

export interface PteroWipe {
  id: number;
  name: string;
  description: string;
  size?: number | null;
  seed?: number | null;
  random_seed?: number | boolean;
  random_level?: number | boolean;
  level?: string | null;
  files?: string | null;
  blueprints?: number | boolean;
  time?: string | null;
  repeat?: unknown;
  closest?: string | null;
  commands?: PteroCommand[];
  // Часовой пояс панели — проставляет клиент, в ответе он общий для всех задач.
  timezone?: string;
}

const validZone = (tz: unknown): tz is string => {
  if (typeof tz !== "string" || !tz) return false;
  try {
    new Intl.DateTimeFormat("ru-RU", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

// Ближайший запуск задачи (поле closest) в поясе панели.
export function nextRun(wipe: PteroWipe): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(wipe.closest ?? "");
  if (!m) return null;
  return zonedToDate({ year: +m[1]!, month: +m[2]!, day: +m[3]! }, { hour: +m[4]!, minute: +m[5]! }, wipe.timezone ?? PTERO_TZ);
}

const dayIn = (d: Date, tz: string) => {
  const p = zonedParts(d, tz);
  return `${p.year}-${p.month}-${p.day}`;
};

// Задача, ближайший запуск которой приходится на день вайпа (в поясе панели).
export function wipeForDate(wipes: PteroWipe[], wipeAt: Date): PteroWipe | null {
  return wipes.find((w) => {
    const run = nextRun(w);
    const tz = w.timezone ?? PTERO_TZ;
    return run !== null && dayIn(run, tz) === dayIn(wipeAt, tz);
  }) ?? null;
}

// Ответ GET расширения. Задачи приходят простым массивом; на случай старого формата
// понимаем и обёртку {data: [{attributes}]}, и команды в relationships.
export function parseWiperState(body: unknown): PteroWipe[] {
  const b = (body ?? {}) as { wipes?: unknown; timezone?: unknown; data?: { wipes?: unknown; timezone?: unknown } };
  const root = b.wipes === undefined && b.data && !Array.isArray(b.data) ? b.data : b;
  const raw = root.wipes as unknown;
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { data?: unknown[] } | undefined)?.data)
      ? (raw as { data: { attributes?: unknown }[] }).data.map((d) => d.attributes ?? d)
      : [];
  const timezone = validZone(root.timezone) ? root.timezone : undefined;
  return list.map((item) => {
    const w = item as PteroWipe & { relationships?: { commands?: { data?: { attributes: PteroCommand }[] } } };
    const commands = Array.isArray(w.commands) ? w.commands : (w.relationships?.commands?.data ?? []).map((c) => c.attributes);
    const { relationships: _, ...rest } = w;
    return { ...rest, commands: commands.map((c) => ({ command: String(c.command ?? ""), time: c.time })), ...(timezone ? { timezone } : {}) };
  });
}

// Тело PUT: все текущие поля задачи, новая ссылка и флаг. Расширение сохраняет задачу целиком
// и пересоздаёт команды, поэтому их передаём как есть, в формате 2.0: [{command, time}].
export function wipeUpdateBody(wipe: PteroWipe, level: string, blueprints: boolean) {
  return {
    name: wipe.name,
    description: wipe.description,
    size: wipe.size ?? null,
    seed: wipe.seed ?? null,
    random_seed: wipe.random_seed ?? 0,
    random_level: wipe.random_level ?? 0,
    level,
    files: wipe.files ?? "",
    commands: (wipe.commands ?? []).map((c) => ({ command: c.command, time: c.time })),
    // В 2.0 флаги приходят как true/false: отдаём так же.
    blueprints,
    time: wipe.time ?? null,
    repeat: wipe.repeat ?? null,
  };
}

export class PterodactylClient {
  private readonly base: string;

  constructor(
    baseUrl: string,
    private readonly apiKey: string,
  ) {
    this.base = baseUrl.replace(/\/+$/, "");
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch(this.base + path, {
        method,
        headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json", "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status !== 429) return res;
      await res.body?.cancel();
      await sleep(5000 * (attempt + 1));
    }
    throw new PterodactylError("Панель отвечает 429 (слишком много запросов)");
  }

  private wiper(uuid: string, path = "/") {
    return `/api/client/servers/${encodeURIComponent(uuid)}/extensions/rust-server-wiper${path}`;
  }

  private async fail(res: Response, what: string): Promise<never> {
    if (res.status === 401) throw new PterodactylError("401: панель не приняла API-ключ. Нужен клиентский ключ ptlc_ (Аккаунт → API Credentials)");
    if (res.status === 403) throw new PterodactylError("403: у владельца ключа нет доступа к серверу или права Rust Server Wiper → manage");
    if (res.status === 404) throw new PterodactylError("404: расширение Rust Server Wiper выключено, сервер не найден или панель ещё не 2.0");
    throw new PterodactylError(`${what} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  async listWipes(uuid: string): Promise<PteroWipe[]> {
    const res = await this.request("GET", this.wiper(uuid));
    if (res.status !== 200) return this.fail(res, "GET rust-server-wiper");
    return parseWiperState(await res.json());
  }

  // Меняет в задаче вайпа ссылку на карту (level) и флаг «Wipe Blueprints».
  async updateWipe(uuid: string, wipe: PteroWipe, level: string, blueprints: boolean): Promise<void> {
    const res = await this.request("PUT", this.wiper(uuid, `/wipes/${wipe.id}`), wipeUpdateBody(wipe, level, blueprints));
    if (res.status < 200 || res.status >= 300) return this.fail(res, `PUT wipes/${wipe.id}`);
  }

  // Принимает ли панель ключ и какие серверы ему доступны.
  async whoami(): Promise<{ status: number; servers: { id: string; name: string }[] }> {
    const res = await this.request("GET", "/api/client");
    if (res.status !== 200) return { status: res.status, servers: [] };
    const body = (await res.json()) as { data?: { attributes: { identifier: string; name: string } }[] };
    return { status: 200, servers: (body.data ?? []).map((d) => ({ id: d.attributes.identifier, name: d.attributes.name })) };
  }
}
