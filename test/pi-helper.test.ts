import { describe, expect, it } from "vitest";
import { commandsOf, registerHelper } from "../pi/hindsight-moments";

const RULES = {
  enabled: true,
  cards: [{ tool: "gog", machine: null, text: "gog gmail search --readonly; нужна GOG_HOME" }],
  ordinary: ["grep", "cd"],
  risky: [{ name: "rsync --delete", tool: "rsync", pattern: "\\brsync\\b.*--delete" }],
};

/** A stand-in for Pi: keeps the handlers and what the helper sent. */
function helper(notes: string | null = "- [world] заметка", rules: object | null = RULES, context = "") {
  const handlers: Record<string, (event: any, ctx: any) => any> = {};
  const asked: any[] = [];
  const sent: any[] = [];
  registerHelper(
    { on: (name: string, fn: any) => { handlers[name] = fn; }, sendMessage: (m: any) => { sent.push(m); } } as never,
    async (method, input) => {
      asked.push({ method, ...input });
      if (!rules) throw new Error("down");
      return method === "helperRules" ? rules : { text: notes };
    },
    "thr_1",
  );
  const ctx = { sessionManager: { buildContextEntries: () => [context] } };
  const emit = (name: string, event: any) => handlers[name](event, ctx);
  const call = (command: string) => emit("tool_call", { toolName: "bash", input: { command } });
  const result = (command: string, isError: boolean) =>
    emit("tool_result", { toolName: "bash", input: { command }, isError, content: [{ type: "text", text: "keyring error" }] });
  return { emit, call, result, asked, sent };
}

describe("commandsOf", () => {
  it.each([
    ["cd /tmp && GOG_HOME=x /opt/bin/gog gmail | grep a", ["cd", "gog", "grep"]],
    ["ssh -o BatchMode=yes bb-linux 'export A=1; gog auth list'", ["ssh", "export", "gog"]],
    ["sudo timeout 30 docker ps", ["docker"]],
    ["echo $(date)", ["echo", "date"]],
    ["C:\\tools\\gog.exe gmail && C:/bin/Docker.CMD ps", ["gog", "docker"]],
  ])("%s", (command, expected) => {
    expect(commandsOf(command)).toEqual(expect.arrayContaining(expected));
  });

  // Live: "db" and "E" were taken for tools, and memory answered with a switchboard DB-0 and birth records.
  it.each([
    ["cat > a.py <<'E'\nimport json\ndb=open('x')\nE\nscp a.py host:", ["cat", "scp"]],
    ["python3 -I - <<E\nfor x in y: print(x)\nE", ["python3"]],
    ["python3 -c 'import json; db = 1'\nls", ["python3", "ls"]],
    ["export RTK_DB_PATH='/var/T/history.db'; ls", ["export", "ls"]],
    ["ssh nuc bash -s <<'E'\ngog auth list\nE", ["ssh", "gog"]],
    // Live: hints were looked up for "rtk" and for the 1 of 2>&1.
    ["rtk glab mr list 2>&1 | rtk proxy tail -5", ["glab", "tail"]],
    ["foo a >&2 && bar &> /tmp/x; baz 2>/dev/null", ["foo", "bar", "baz"]],
    // Live: hints were looked up for "n", "-A42", "exclusive", "ts" and "done", all cut out of quotes, braces and loops.
    ["gh repo view x 2>&1; printf '\\nStatus: a|b\\n' -A42; git remote -v # don't; stop", ["gh", "printf", "git"]],
    ["grep -vE 'sessions|exclusive|fail' a | head; ls vite.config.{js,ts}", ["grep", "head", "ls"]],
    ["for f in a b; do : > \"$f\"; done; ssh -p 22 nuc 'bash -lc \"command -v glab\"; ls x'", ["bash", "command", "ssh", "ls"]],
    ["note() { echo \"$1 $(bb status)\"; }; note 'a; b'", ["bb", "echo"]],
  ])("takes no words of a script or a file for commands: %s", (command, expected) => {
    expect(commandsOf(command)).toEqual(expected);
  });
});

describe("Pi helper", () => {
  it("stops the first run of a tool once to show its card, and not again when the session already has it", async () => {
    const h = helper();
    expect((await h.call("gog gmail search")).reason).toContain("GOG_HOME");
    expect(await h.call("gog gmail search")).toBeUndefined();
    expect(await h.call("ls -la")).toBeUndefined();
    const seen = helper(null, RULES, "[карточка запуска: gog]");
    expect(await seen.call("gog gmail search")).toBeUndefined();
  });

  it("shows the card of the thread's own machine when there is one", async () => {
    const cards = [{ tool: "gog", machine: "Mac", text: "на маке" }, { tool: "gog", machine: "nuc", text: "на нуке" }];
    const mac = await helper(null, { ...RULES, machine: "Mac", cards }).call("gog gmail");
    expect(mac.reason).toContain("на маке");
    expect(mac.reason).not.toContain("на нуке");
    expect((await helper(null, { ...RULES, machine: "win", cards }).call("gog gmail")).reason).toContain("машина: nuc");
  });

  it("stops a risky command once, and only when memory has a lesson", async () => {
    const h = helper("- [world] rsync --delete стёр файлы");
    expect((await h.call("rsync -a --delete a/ b/")).reason).toContain("стёр файлы");
    expect(await h.call("rsync -a --delete a/ b/")).toBeUndefined();
    expect(await helper(null).call("rsync -a --delete a/ b/")).toBeUndefined();
  });

  it("asks memory only about a command that can have failed: the last statement, or one the error names", async () => {
    const asks = async (command: string) => { const h = helper(); await h.result(command, true); return h.asked.filter((a) => a.moment === "failed").map((a) => a.tool); };
    expect(await asks("gog auth list; grep x missing")).toEqual([]);
    expect(await asks("gog auth list && grep x missing")).toEqual(["gog"]);
    expect(await asks("keyring unlock; grep x missing")).toEqual(["keyring"]);
    expect(await asks("set -e; gog auth list; grep x missing")).toEqual(["gog"]);
  });

  it("adds notes to a failed run once per tool, skips ordinary tools, and asks to save a card when it works later", async () => {
    const h = helper();
    expect((await h.result("foo --bad", true)).content.at(-1).text).toContain("заметка");
    expect(await h.result("foo --bad", true)).toBeUndefined();
    expect(await h.result("grep a b", true)).toBeUndefined();
    expect((await h.result("foo --good", false)).content.at(-1).text).toContain("kind=howto");
    expect(await h.result("foo --good", false)).toBeUndefined();
  });

  it("asks about the command the error names, or else the last one, not the first of the line", async () => {
    const h = helper();
    await h.result("foo a && keyring list && bar b", true);
    await h.result("foo a; baz b", true);
    expect(h.asked.filter((a) => a.moment === "failed").map((a) => a.tool)).toEqual(["keyring", "baz"]);
  });

  it("gives the thread's notes back after a compaction and may show cards again", async () => {
    const h = helper();
    await h.call("gog gmail");
    await h.emit("session_compact", {});
    expect(h.sent[0].content).toContain("заметка");
    expect((await h.call("gog gmail")).block).toBe(true);
  });

  it("does nothing when the plugin is down or switched off", async () => {
    for (const h of [helper("x", null), helper("x", { ...RULES, enabled: false })]) {
      expect(await h.call("gog gmail; rsync --delete a b")).toBeUndefined();
      expect(await h.result("foo", true)).toBeUndefined();
      await h.emit("session_compact", {});
      expect(h.sent).toEqual([]);
    }
  });
});
