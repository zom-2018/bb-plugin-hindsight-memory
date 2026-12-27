// Pi / Pi-Bolt extension: the moments bb cannot see from outside the agent.
// Copy it to ~/.pi-bolt/agent/extensions/ (or ~/.pi/agent/extensions/) on each machine.
//
//   first run of a tool that has a run card -> the call stops once and shows the card
//   risky command with a lesson in memory   -> the call stops once and shows the lesson
//   failed run                              -> notes about the tool are added to the result
//   compaction                              -> the thread's own decisions and state come back
//
// The rules and the search live in the bb plugin hindsight-memory (lib/moments.ts). Outside a bb
// thread, with the plugin off or down, the extension does nothing.

interface Rules {
  enabled: boolean;
  machine?: string | null;
  cards: Array<{ tool: string; machine: string | null; text: string }>;
  ordinary: string[];
  risky: Array<{ name: string; tool: string; pattern: string }>;
}
type Ask = (method: "helperRules" | "recallMoment", input: Record<string, unknown>) => Promise<unknown>;
/** The part of Pi's ExtensionAPI used here; the package is not a dependency of the plugin. */
interface Pi {
  on(event: string, handler: (event: any, ctx: any) => unknown): void;
  sendMessage(message: { customType: string; content: string; display: boolean }): void;
}

const ASK_TIMEOUT_MS = 5000;
const RULES_TTL_MS = 600_000;
const MAX_ERROR_CHARS = 400;
const PREFIX = /^(?:rtk|proxy|sudo|env|nohup|time|timeout|exec|if|elif|while|until|then|do|else|!|[A-Za-z_]\w*=.*|\d+[smhd]?|\d*[<>].*)$/s;
const KEYWORD = /^(?:for|case|select|function|done|fi|esac|in|break|continue)$/;
const SHELL = /^(?:ssh|eval|(?:ba|z|da)?sh)$/; // their quoted arguments are commands too
const NAME = /^[A-Za-z_][\w.-]*\+*$/; // g++ is a command, n+40 is not

const HEREDOC = /([^\n]*)<<-?\s*(['"]?)(\w+)\2([^\n]*)\n(?:([\s\S]*?)\n)?[ \t]*\3(?=\n|$)/g;
const REDIRECT = /\d*[<>]&\d*-?|&>>?/g; // the & of 2>&1 would split the line

/** Drops file contents and scripts in other languages: their words are not commands. */
function shellOnly(line: string): string {
  return line
    .replace(HEREDOC, (_all, before: string, _quote, _word, after: string, body = "") =>
      /\b(?:ba|z|s)?sh\b/.test(before) && !/\b(?:cat|python3?|node|psql|sqlite3|tee)\b/.test(before) ? `${before}${after}\n${body}` : `${before}${after}`)
    .replace(REDIRECT, " ");
}

/** End of the $(...) that opens at `from`: the index of its closing bracket. */
function closing(line: string, from: number): number {
  let depth = 0;
  for (let i = from; i < line.length; i++) {
    if (line[i] === "(") depth++;
    else if (line[i] === ")" && --depth === 0) return i;
  }
  return line.length;
}

/** Commands of a shell line, one list per statement (a; b), also inside ssh '...' and $(...). A rough reader, not a shell. */
function statementsOf(line: string): string[][] {
  const text = shellOnly(line);
  const statements: string[][] = [[]];
  let words: Array<{ text: string; quoted: boolean }> = [];
  let word: { text: string; quoted: boolean } | null = null;
  const nested = (script: string) => { // its last statement decides how the outer one ends
    const inner = statementsOf(script);
    statements.at(-1)!.push(...(inner.pop() ?? []));
    statements.splice(-1, 0, ...inner);
  };
  const endWord = () => { if (word) words.push(word); word = null; };
  const endCommand = () => {
    endWord();
    const rest = words.slice();
    words = [];
    while (rest[0] && PREFIX.test(rest[0].text)) rest.shift();
    if (!rest[0] || KEYWORD.test(rest[0].text)) return;
    const name = rest[0].text.split(/[\\/]/).at(-1)!;
    const windows = name.match(/^(.+)\.(?:exe|cmd|bat|ps1)$/i); // Windows ignores the case of a file name
    if (NAME.test(name)) statements.at(-1)!.push(windows ? windows[1].toLowerCase() : name);
    if (rest.some((w) => !w.quoted && SHELL.test(w.text.split("/").at(-1)!))) for (const w of rest) if (w.quoted) nested(w.text);
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      word ??= { text: "", quoted: true };
      for (i++; i < text.length && text[i] !== c; i++) {
        if (c === '"' && text[i] === "\\") word.text += text[++i] ?? "";
        else if (c === '"' && text[i] === "$" && text[i + 1] === "(") { const end = closing(text, i + 1); nested(text.slice(i + 2, end)); i = end; }
        else word.text += text[i];
      }
    } else if (c === "$" && text[i + 1] === "(") {
      const end = closing(text, i + 1);
      nested(text.slice(i + 2, end));
      word ??= { text: "$", quoted: false };
      i = end;
    } else if (c === "\\" && text[i + 1] === "\n") i++;
    else if (c === "#" && !word) while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    else if (c === " " || c === "\t") endWord();
    else if (/[;&|\n()`]/.test(c) || (/[{}]/.test(c) && !word && /[\s;]|^$/.test(text[i + 1] ?? ""))) {
      endCommand();
      if ((c === ";" || c === "\n") && statements.at(-1)!.length > 0) statements.push([]);
    } else (word ??= { text: "", quoted: false }).text += c;
  }
  endCommand();
  const own = [...text.matchAll(/(?:^|[\s;])([\w-]+)\s*\(\)\s*\{/g)].map((m) => m[1]); // functions of the line itself
  return statements.map((names) => names.filter((name) => !own.includes(name))).filter((names) => names.length > 0);
}

/** Names of the commands a shell line runs. */
export function commandsOf(line: string): string[] {
  return [...new Set(statementsOf(line).flat())];
}

export function registerHelper(pi: Pi, ask: Ask, threadId: string) {
  let rules: { at: number; value: Promise<Rules | null> } | null = null;
  const stopped = new Set<string>(); // cards and risks already shown since the last compaction
  const failed = new Set<string>();
  const hinted = new Set<string>();

  function currentRules(): Promise<Rules | null> {
    if (!rules || Date.now() - rules.at > RULES_TTL_MS) {
      rules = { at: Date.now(), value: ask("helperRules", { threadId }).then((r) => ((r as Rules).enabled ? (r as Rules) : null), () => null) };
    }
    return rules.value;
  }

  async function recall(moment: "failed" | "risky" | "compact" | "card", tool?: string, query?: string): Promise<string | null> {
    try {
      return ((await ask("recallMoment", { threadId, moment, ...(tool ? { tool } : {}), ...(query ? { query: query.slice(0, 4000) } : {}) })) as { text: string | null }).text;
    } catch {
      return null;
    }
  }

  const commandIn = (event: any): string => (typeof event.input?.command === "string" ? event.input.command : "");

  pi.on("session_start", () => { void currentRules(); });

  pi.on("tool_call", async (event, ctx) => {
    const command = commandIn(event);
    const r = command ? await currentRules() : null;
    if (!r) return undefined;
    const shown: string[] = [];

    const names = commandsOf(command);
    const context = () => JSON.stringify(ctx.sessionManager.buildContextEntries());
    for (const tool of new Set(r.cards.map((c) => c.tool))) {
      const mark = `[карточка запуска: ${tool}]`;
      if (!names.includes(tool) || stopped.has(mark)) continue;
      stopped.add(mark);
      if (context().includes(mark)) continue; // the agent was restarted, its context already has the card
      const cards = r.cards.filter((c) => c.tool === tool);
      const here = cards.filter((c) => c.machine === r.machine);
      void recall("card", tool, command); // only so that the thread shows it
      for (const c of here.length > 0 ? here : cards) shown.push(`${mark}${c.machine ? ` машина: ${c.machine}` : ""}\n${c.text}`);
    }
    for (const risk of r.risky) {
      if (stopped.has(risk.name) || !new RegExp(risk.pattern, "i").test(command)) continue;
      stopped.add(risk.name);
      const notes = await recall("risky", risk.tool, `${risk.name}: ${command}`);
      if (notes) shown.push(`Рискованное действие: ${risk.name}. Вот что уже случалось или о чём просил владелец:\n${notes}`);
    }
    if (shown.length === 0) return undefined;
    return {
      block: true,
      reason: `Память остановила этот запуск один раз, команда не выполнялась.\n\n${shown.join("\n\n")}\n\nЭто заметки, а не приказ. Сверь с ними команду и запусти её снова: второй раз остановки не будет.`,
    };
  });

  pi.on("tool_result", async (event) => {
    const command = commandIn(event);
    const r = command ? await currentRules() : null;
    if (!r) return undefined;
    const tools = commandsOf(command).filter((name) => !r.ordinary.includes(name));
    const add = (text: string) => ({ content: [...event.content, { type: "text", text }] });
    if (!event.isError) {
      const tool = tools.find((name) => failed.has(name) && !hinted.has(name));
      if (!tool) return undefined;
      hinted.add(tool);
      return add(`[память] ${tool} сначала падал, теперь сработал. Если дело было в параметрах, окружении или машине, сохрани карточку: hindsight_retain kind=howto tool=${tool}. Только имена переменных, без значений.`);
    }
    const error = event.content.map((c: any) => (c.type === "text" ? c.text : "")).join("\n").slice(-MAX_ERROR_CHARS);
    // A line of several commands does not say which one failed: the one the error names, or else one of the last statement,
    // whose exit code the line returns. With set -e any of them could have stopped it.
    const last = /\bset -\w*e/.test(command) ? tools : tools.filter((name) => statementsOf(command).at(-1)!.includes(name));
    const tool = tools.find((name) => error.split(/[^\w.+-]+/).includes(name)) ?? last.at(-1);
    if (!tool || failed.has(tool)) return undefined;
    failed.add(tool);
    const notes = await recall("failed", tool, `${tool}: ${command.slice(0, 100)}\n${error}`);
    return notes ? add(notes) : undefined;
  });

  pi.on("session_compact", async () => {
    stopped.clear();
    if (!(await currentRules())) return;
    const notes = await recall("compact");
    if (notes) pi.sendMessage({ customType: "hindsight-memory", content: `Контекст сжат. Что этот тред уже решил и где остановился:\n${notes}`, display: true });
  });
}

export default function hindsightMoments(pi: Pi) {
  const { BB_SERVER_URL: server, BB_THREAD_ID: threadId, BB_THREAD_TOKEN: token } = process.env;
  if (!server || !threadId) return;
  registerHelper(pi, async (method, input) => {
    const response = await fetch(`${server.replace(/\/+$/, "")}/api/v1/plugins/hindsight-memory/rpc/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    const body = (await response.json()) as { ok: boolean; result?: unknown };
    if (!body.ok) throw new Error(`rpc ${method}: ${response.status}`);
    return body.result;
  }, threadId);
}
