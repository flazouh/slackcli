/**
 * The script `ego-browser nodejs` runs for one browser call. It works inside the
 * signed-in app.slack.com tab of its own task space, so the request is the web
 * client's own: same cookies, same origin, same browser. Slack Enterprise Grid
 * ends a session whose cookie shows up outside that browser, which is why the
 * call is made here and not replayed from the terminal.
 *
 * The tokens stay in the page. Only Slack's answer leaves it.
 */
export const SLACK_PAGE_MARKER = "SLACKCLI_JSON:";

export const SLACK_PAGE_SCRIPT = String.raw`
const MARKER = "SLACKCLI_JSON:";
const SPACE = INPUT.space;
const ORIGIN = "https://app.slack.com";
const SIGN_IN_WAIT = 20000;

function emit(value) {
  console.log(MARKER + JSON.stringify(value));
}

async function space() {
  const existing = (await listTaskSpaces()).filter((s) => s.name === SPACE);
  if (existing.length === 0) return { task: await taskSpace(SPACE), withUser: false };
  const found = existing[0];
  if (found.ownership === "agent") return { task: await taskSpace(found.id), withUser: false };
  if (found.ownership === "agentDelegatedToUser") {
    return { task: await takeOverTaskSpace(found.id), withUser: true };
  }
  return { task: await claimTaskSpace(found.id), withUser: true };
}

async function openClient(task) {
  for (const page of await task.pages()) {
    if ((await page.url()).startsWith(ORIGIN + "/client")) return page;
  }
  return undefined;
}

async function clientPage(task) {
  const open = await openClient(task);
  if (open !== undefined) return open;
  const pages = await task.pages();
  const page = pages.length > 0 ? pages[0] : await task.newPage();
  await page.goto(ORIGIN + "/client");
  return page;
}

function readTeamIds() {
  const config = JSON.parse(localStorage.getItem("localConfig_v2") || "{}");
  const teams = config.teams || {};
  return Object.keys(teams).filter((id) => typeof teams[id].token === "string");
}

async function signedInTeams(page) {
  const deadline = Date.now() + SIGN_IN_WAIT;
  while (Date.now() < deadline) {
    if ((await page.url()).startsWith(ORIGIN + "/client")) {
      const ids = await page.evaluate(readTeamIds);
      if (ids.length > 0) return ids;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return [];
}

// Enterprise Grid keeps an org token under the E… id and a workspace token under
// the T… id. The preferred one goes first, the other is the fallback.
function ordered(ids, scope) {
  const first = scope === "org" ? "E" : "T";
  return [...ids.filter((id) => id.startsWith(first)), ...ids.filter((id) => !id.startsWith(first))];
}

async function callMethod(page, ids) {
  return await page.evaluate(
    async ({ method, params, order, wrongToken }) => {
      const teams = JSON.parse(localStorage.getItem("localConfig_v2") || "{}").teams || {};
      let last = { status: 0, body: { ok: false, error: "no_usable_token" } };
      for (const id of order) {
        const form = new FormData();
        for (const [key, value] of Object.entries(params)) form.append(key, value);
        form.append("token", teams[id].token);
        const response = await fetch("/api/" + method, { method: "POST", body: form, credentials: "include" });
        const retryAfter = Number(response.headers.get("retry-after") || "0");
        const text = await response.text();
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          return { status: response.status, retryAfter, body: null };
        }
        last = { status: response.status, retryAfter, body };
        if (body.ok || !wrongToken.includes(body.error)) return last;
      }
      return last;
    },
    { method: INPUT.method, params: INPUT.params, order: ordered(ids, INPUT.scope), wrongToken: INPUT.wrongToken }
  );
}

async function download(task, page) {
  const target = new URL(INPUT.url);
  const options = { credentials: "include", saveAs: INPUT.saveAs, timeout: 60000 };
  try {
    const response = await page.fetch(target.toString(), options);
    return { status: response.status, contentType: response.headers["content-type"] };
  } catch {
    // The file host does not allow the client origin, so a helper tab on the
    // file host makes the same request as a same-origin one.
    const helper = await task.newPage();
    try {
      await helper.goto(target.origin + "/robots.txt");
      const response = await helper.fetch(target.pathname + target.search, options);
      return { status: response.status, contentType: response.headers["content-type"] };
    } finally {
      await helper.close();
    }
  }
}

// A tab the user holds may be mid sign-in, so it is never reloaded: without an
// open Slack client it goes straight back to them.
const { task, withUser } = await space();
const page = withUser ? await openClient(task) : await clientPage(task);
const ids = page === undefined ? [] : await signedInTeams(page);
if (ids.length === 0) {
  emit({ kind: "signedOut", space: task.spaceId });
  await task.handOff();
} else if (INPUT.kind === "download") {
  emit({ kind: "file", ...(await download(task, page)) });
} else {
  emit({ kind: "answer", ...(await callMethod(page, ids)) });
}
`;
