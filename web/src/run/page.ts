// Run a steward (testnet): choose a strategy, name it, make its key (in this browser or with one
// command on your machine), sign with your NEAR wallet, and the swarm desk creates the account
// <name>-<strategy>.swarm.steadfi.testnet with that key and a little testnet NEAR. You run the
// steward on your own machine; this page turns LIVE when its first signed report reaches the feed.
// The private key never leaves the browser or the machine it was made on.
import { icon } from "../icons";
import { colourOf, RISK, RISK_WORD, RULE, tileHtml } from "../board/model";
import { connectNear, nearAccount, nearSignMessage, onNearAccount, setNearNetwork } from "../wallet/near";
import { createMessage, nameProblem, SWARM_CONTRACT, SWARM_CONTRACTS, SWARM_STRATEGIES, swarmAccount, swarmEnvFile, type Strategy, type SwarmContract } from "../../../stewards/src/swarmmsg";
import { canMakeKeys, makeNearKey } from "./keys";

const RECIPIENT = "usestead.xyz";
const REPO = "https://github.com/Samuel-Chuku/stead";
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const feedUrl = () => (import.meta as any).env?.VITE_LIVE_FEED ?? (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? "http://127.0.0.1:8788" : "https://live.usestead.xyz");
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

type KeyPath = "here" | "machine";
export function mountRun(root: HTMLElement): () => void {
  setNearNetwork("testnet");
  let strategy: Strategy | null = null;
  let contract: SwarmContract = SWARM_CONTRACT;
  let name = "";
  let check: { account: string; ok: boolean; problem: string | null; home?: string | null } | null = null;
  let path: KeyPath = "here";
  let canHere = true;
  let made: { secretKey: string; publicKey: string } | null = null;
  let pasted = "";
  let owner: string | null = null;
  let busy = "";
  let error = "";
  let created: { account: string; tx: string | null; home: string | null } | null = null;
  let downloaded = false;
  let live: "waiting" | "registered" | "live" = "waiting";
  let gone = false;
  let nameTimer: ReturnType<typeof setTimeout> | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;

  const publicKey = () => (path === "here" ? made?.publicKey ?? "" : pasted.trim());
  const keyOk = () => /^ed25519:[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(publicKey());
  const account = () => (strategy && !nameProblem(name, strategy) ? swarmAccount(name, strategy) : null);

  const strategyCards = () =>
    SWARM_STRATEGIES.map(
      (s) => `<label class="st-run-strat${strategy === s ? " is-on" : ""}" style="--sc: ${colourOf(s)}">
        <input type="radio" name="st-run-strat" value="${s}"${strategy === s ? " checked" : ""}${created ? " disabled" : ""}>
        <span class="st-run-strat-top">${tileHtml(s, 26)}<span class="st-run-strat-name">${s}</span>
          <span class="st-risk" role="img" aria-label="Risk appetite: ${RISK_WORD[RISK[s]]}">${[1, 2, 3, 4, 5].map((i) => `<span class="st-pip${i <= RISK[s] ? " st-pip--on" : ""}"></span>`).join("")}</span></span>
        <span class="st-run-strat-rule">${esc(RULE[s])}</span>
      </label>`,
    ).join("");

  const CHAIN_WORD: Record<string, string> = { "base-sepolia": "Base Sepolia", "arbitrum-sepolia": "Arbitrum Sepolia", sepolia: "Sepolia" };
  const testEthWhere = () => SWARM_CONTRACTS[contract].chains.map((c) => CHAIN_WORD[c] ?? c).join(" and ");
  const contractPicker = () => `<div class="st-seg st-run-path" role="group" aria-label="Where it bids">${(Object.keys(SWARM_CONTRACTS) as SwarmContract[])
    .map((c) => `<button type="button" data-contract="${c}" aria-pressed="${contract === c}">${esc(SWARM_CONTRACTS[c].label.toUpperCase())} · ${esc(SWARM_CONTRACTS[c].pair.split("/")[0])}</button>`)
    .join("")}</div>
    <p class="st-run-note">${contract === SWARM_CONTRACT
      ? `Joins <span class="st-mono">${SWARM_CONTRACT}</span>: WETH/USDC positions on Base Sepolia and Arbitrum Sepolia, topped up with its home's test ETH. The default, and where most demo rescues run.`
      : `Joins <span class="st-mono">${esc(contract)}</span>: LINK/DAI positions on Sepolia. It mints test LINK from Aave's faucet when it starts; its test ETH only pays gas.`}</p>`;

  const commands = (acct: string) => `<pre class="st-run-cmd"><code>git clone ${REPO}.git && cd stead
# put .env.swarm here, at the repo root
docker compose -f stewards/deploy/docker-compose.swarm.yml up -d --build
docker compose -f stewards/deploy/docker-compose.swarm.yml logs -f</code></pre>
    <p class="st-run-note">Without Docker: <code>cd stewards && npm ci --ignore-scripts && STEAD_ENV_FILE=../.env.swarm npx tsx scripts/steward.ts</code>. On first start it registers <span class="st-mono">${esc(acct)}</span> as a steward, asks for its daily test ETH on ${testEthWhere()}, and starts reporting.</p>`;

  const paint = () => {
    if (gone) return;
    const focus = (document.activeElement as HTMLElement | null)?.dataset?.focusKey;
    const sel = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    const acct = account();
    const step2 = !!strategy, step3 = !!acct && !!check?.ok, step4 = step3 && keyOk();
    root.innerHTML = `<section class="st-panel st-page st-run">
      <div class="st-label">RUN A STEWARD · TESTNET</div>
      <h1 class="st-page-title">Run your own steward</h1>
      <p class="st-list-sub">A steward is an agent that bids to rescue Aave positions with its own capital, under the same contract rules as Stead's. Yours runs on your machine and joins the swarm: its account is a sub-account of <span class="st-mono">swarm.steadfi.testnet</span>, created for you with your steward's key. Stead never sees that key. Testnet only.</p>
      <ol class="st-try-steps">
        <li class="${strategy ? "is-done" : "is-now"}">
          <div class="st-try-step-head"><span class="st-label">1 · STRATEGY AND MARKET</span>${strategy ? `<span class="st-try-ok">${icon("check", 12)} ${strategy}</span>` : ""}</div>
          <p>Where your steward starts. You can change its settings later; its name keeps the strategy it started as.</p>
          <div class="st-run-strats" role="radiogroup" aria-label="Strategy">${strategyCards()}</div>
          <p class="st-run-where">Where it bids (you can change this later in its settings file):</p>
          ${contractPicker()}
        </li>
        <li class="${!step2 ? "" : step3 ? "is-done" : "is-now"}">
          <div class="st-try-step-head"><span class="st-label">2 · NAME IT</span>${step3 ? `<span class="st-try-ok">${icon("check", 12)} free</span>` : ""}</div>
          <label class="st-run-name"><span class="st-select-label">Name</span><input type="text" inputmode="latin" autocomplete="off" spellcheck="false" maxlength="20" placeholder="alice" value="${esc(name)}" data-name data-focus-key="name"${!step2 || created ? " disabled" : ""}></label>
          <p class="st-run-acct">${acct ? `<span class="st-mono">${esc(acct)}</span>` : `<span class="st-quiet">2–20 lowercase letters or digits</span>`}${check && acct === check.account && !check.ok ? ` · <span role="alert">${esc(check.problem ?? "not available")}</span>` : ""}${name && strategy && nameProblem(name, strategy) ? ` · <span role="alert">${esc(nameProblem(name, strategy)!)}</span>` : ""}</p>
        </li>
        <li class="${!step3 ? "" : step4 ? "is-done" : "is-now"}">
          <div class="st-try-step-head"><span class="st-label">3 · ITS KEY</span>${step4 ? `<span class="st-try-ok">${icon("check", 12)} ready</span>` : ""}</div>
          <div class="st-seg st-run-path" role="group" aria-label="Where the key is made">
            <button type="button" data-path="here" aria-pressed="${path === "here"}"${!canHere || created ? " disabled" : ""}>MAKE IT HERE</button>
            <button type="button" data-path="machine" aria-pressed="${path === "machine"}"${created ? " disabled" : ""}>ON YOUR MACHINE</button>
          </div>
          ${path === "here"
            ? `<p>This browser makes the key pair. After the account is created you download <span class="st-mono">.env.swarm</span> with the private key in it; only the public key is sent to Stead.${canHere ? "" : " This browser can't make Ed25519 keys: use your machine."}</p>
               ${made ? `<p class="st-run-acct">Public key <span class="st-mono">${esc(short(made.publicKey))}</span></p>` : step3 && canHere ? `<button type="button" class="st-secondary st-cut" data-make><span class="cut-label">MAKE THE KEY</span></button>` : ""}`
            : `<p>Safest: the private key never touches a browser. On the machine that will run the steward:</p>
               <pre class="st-run-cmd"><code>git clone ${REPO}.git && cd stead/stewards && npm ci --ignore-scripts
npx tsx scripts/steward-init.ts ${esc(name || "<name>")} ${esc(strategy ?? "<strategy>")}${contract === SWARM_CONTRACT ? "" : ` --contract ${esc(contract.split(".")[0])}`}</code></pre>
               <p>It writes <span class="st-mono">.env.swarm</span> at the repo root and prints the public key. Paste it here:</p>
               <label class="st-run-name"><span class="st-select-label">Public key</span><input type="text" autocomplete="off" spellcheck="false" placeholder="ed25519:…" value="${esc(pasted)}" data-paste data-focus-key="paste"${!step3 || created ? " disabled" : ""}></label>`}
        </li>
        <li class="${!step4 ? "" : created ? "is-done" : "is-now"}">
          <div class="st-try-step-head"><span class="st-label">4 · CREATE THE ACCOUNT</span>${created ? `<span class="st-try-ok">${icon("check", 12)} created</span>` : owner ? `<span class="st-try-ok">${esc(owner)}</span>` : ""}</div>
          <p>Your NEAR testnet wallet signs one message naming the account and its key; nothing is sent from your wallet. The swarm desk then creates the account with 0.3 testnet NEAR for its registration and bid bonds. One new steward a day per wallet, three at most.</p>
          ${created
            ? `<p>${created.tx ? `<a class="st-textlink st-extlink" href="https://testnet.nearblocks.io/txns/${esc(created.tx)}" target="_blank" rel="noopener">The account's creation on NearBlocks${icon("external", 12)}</a>` : "Created earlier with this key."}${created.home ? ` · home address <span class="st-mono">${esc(short(created.home))}</span>` : ""}</p>`
            : !owner
              ? `<button type="button" class="st-push st-cut" data-connect${!step4 ? ' aria-disabled="true"' : ""}><span class="st-lamp" aria-hidden="true"></span>CONNECT NEAR</button>`
              : `<button type="button" class="st-push st-cut" data-create${!step4 || busy ? ' aria-disabled="true"' : ""}><span class="st-lamp" aria-hidden="true"></span>${busy ? esc(busy) : "SIGN AND CREATE"}</button>`}
          ${error ? `<p class="st-demo-reason st-demo-refusal" role="alert">${esc(error)}</p>` : ""}
        </li>
        <li class="${!created ? "" : live === "live" ? "is-done" : "is-now"}">
          <div class="st-try-step-head"><span class="st-label">5 · RUN IT</span>${live === "live" ? `<span class="st-try-ok">${icon("check", 12)} live</span>` : ""}</div>
          ${created && path === "here" && made ? `<button type="button" class="st-push st-cut" data-download><span class="st-lamp" aria-hidden="true"></span>${downloaded ? "DOWNLOAD .env.swarm AGAIN" : "DOWNLOAD .env.swarm"}</button><p class="st-run-note">It holds the steward's private key: keep it on your machine, never share or commit it. This page forgets it when you leave.</p>` : ""}
          ${created ? commands(created.account) : `<p>Once the account exists: the commands to start it, on your machine, with Docker or Node.</p>`}
          ${created ? `<p class="st-run-live" role="status">${live === "live" ? `<span class="st-state st-state--done"><span class="st-state-dot" aria-hidden="true"></span>Live</span> Its first signed report arrived. <a class="st-textlink" href="#/stewards">See it on the Stewards board</a>.` : live === "registered" ? `<span class="st-state st-state--quiet"><span class="st-state-dot" aria-hidden="true"></span>Registered</span> Waiting for its first signed report…` : `<span class="st-state st-state--quiet"><span class="st-state-dot" aria-hidden="true"></span>Waiting</span> for it to start and register (checked every 20 s).`}</p>` : ""}
        </li>
      </ol>
      <p class="st-list-note">What you risk: test funds only. A winner that misses its top-up deadline loses its 0.1 NEAR bond; claims are owed in the asset you supplied. The contract owner can remove a steward that misbehaves: its open claims still settle.</p>
    </section>`;
    bind();
    if (focus) {
      const el = root.querySelector<HTMLInputElement>(`[data-focus-key="${focus}"]`);
      if (el && !el.disabled) {
        el.focus();
        if (sel) el.setSelectionRange(sel[0], sel[1]);
      }
    }
  };

  const checkName = () => {
    const acct = account();
    check = null;
    if (!acct || !strategy) return paint();
    paint();
    if (nameTimer) clearTimeout(nameTimer);
    nameTimer = setTimeout(async () => {
      try {
        const r = await fetch(`${feedUrl()}/swarm/name?name=${encodeURIComponent(name)}&strategy=${strategy}`, { signal: AbortSignal.timeout(15_000) });
        const j = await r.json();
        if (account() === acct) check = { account: acct, ok: !!j.ok, problem: j.problem ?? j.error ?? null, home: j.home ?? null };
      } catch {
        if (account() === acct) check = { account: acct, ok: false, problem: "the swarm desk didn't answer: try again" };
      }
      paint();
    }, 400);
  };

  async function create() {
    const acct = account();
    if (busy || !acct || !owner || !keyOk() || !strategy) return;
    error = "";
    busy = "SIGN IN YOUR WALLET…";
    paint();
    try {
      const atMs = Date.now();
      const nonce = crypto.getRandomValues(new Uint8Array(32));
      const pk = publicKey();
      const s = await nearSignMessage(createMessage(acct, pk, atMs), RECIPIENT, nonce);
      if (s.accountId && s.accountId !== owner) throw new Error(`the wallet signed as ${s.accountId}, not ${owner}`);
      busy = "CREATING THE ACCOUNT…";
      paint();
      const r = await fetch(`${feedUrl()}/swarm/create`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner, ownerPublicKey: s.publicKey, name, strategy, publicKey: pk, nonce: btoa(String.fromCharCode(...nonce)), atMs, signature: s.signature }),
        signal: AbortSignal.timeout(90_000),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.account) {
        created = { account: j.account, tx: j.tx ?? null, home: j.home ?? null };
        startPoll();
      } else error = j.error ?? `the request failed (HTTP ${r.status})`;
    } catch (e) {
      const m = (e as Error).message;
      error = /reject|cancel|denied|closed/i.test(m) ? "Signing was cancelled: nothing was created." : m;
    }
    busy = "";
    paint();
  }

  const download = () => {
    if (!created || !made || !strategy) return;
    const blob = new Blob([swarmEnvFile({ account: created.account, strategy, privateKey: made.secretKey, contract })], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = ".env.swarm";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    downloaded = true;
    paint();
  };

  function startPoll() {
    if (poll) return;
    const once = async () => {
      if (!created) return;
      try {
        const r = await fetch(`${feedUrl()}/stewards.json`, { signal: AbortSignal.timeout(10_000), cache: "no-store" });
        const j = await r.json();
        const me = (j.stewards ?? []).find((s: { account: string }) => s.account === created!.account);
        const next = !me ? "waiting" : me.liveness === "live" ? "live" : "registered";
        if (next !== live) {
          live = next;
          paint();
        }
        if (live === "live" && poll) clearInterval(poll);
      } catch {
        /* the next check */
      }
    };
    void once();
    poll = setInterval(() => void once(), 20_000);
  }

  function bind() {
    root.querySelectorAll<HTMLInputElement>('input[name="st-run-strat"]').forEach((i) =>
      i.addEventListener("change", () => {
        strategy = i.value as Strategy;
        checkName();
      }),
    );
    root.querySelector<HTMLInputElement>("[data-name]")?.addEventListener("input", (e) => {
      name = (e.target as HTMLInputElement).value.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20);
      checkName();
    });
    root.querySelector<HTMLInputElement>("[data-paste]")?.addEventListener("input", (e) => {
      pasted = (e.target as HTMLInputElement).value;
      paint();
    });
    root.querySelectorAll<HTMLButtonElement>("[data-contract]").forEach((b) =>
      b.addEventListener("click", () => {
        contract = b.dataset.contract as SwarmContract;
        paint();
      }),
    );
    root.querySelectorAll<HTMLButtonElement>("[data-path]").forEach((b) =>
      b.addEventListener("click", () => {
        path = b.dataset.path as KeyPath;
        paint();
      }),
    );
    root.querySelector("[data-make]")?.addEventListener("click", async () => {
      made = await makeNearKey().catch(() => null);
      if (!made) {
        canHere = false;
        path = "machine";
      }
      paint();
    });
    root.querySelector("[data-connect]")?.addEventListener("click", () => void connectNear().catch(() => {}));
    root.querySelector("[data-create]")?.addEventListener("click", () => void create());
    root.querySelector("[data-download]")?.addEventListener("click", download);
  }

  const off = onNearAccount((a) => {
    owner = a;
    paint();
  });
  void nearAccount().then((a) => {
    owner = a;
    paint();
  });
  void canMakeKeys().then((ok) => {
    canHere = ok;
    if (!ok) path = "machine";
    paint();
  });
  // leaving with a made key that was never downloaded: say so (the key is gone after this page)
  const beforeUnload = (e: BeforeUnloadEvent) => {
    if (created && made && !downloaded) e.preventDefault();
  };
  addEventListener("beforeunload", beforeUnload);
  paint();
  return () => {
    gone = true;
    off();
    if (poll) clearInterval(poll);
    if (nameTimer) clearTimeout(nameTimer);
    removeEventListener("beforeunload", beforeUnload);
  };
}
