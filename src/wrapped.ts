// LCRD Wrapped — a shareable, year-in-review card of a wallet's on-chain credit footprint.
// Data comes from GET /wrapped (see backend/credit-score-api/wrapped.js). The user can enter any
// public address or connect their own wallet; an optional signature marks the card "verified as mine".
import "./ui.css";
import "./creditWaitlist"; // shared footer + waitlist on every /credit page
import { connectWallet, proveOwnership, isGAddress } from "./wallet";

const API = import.meta.env.VITE_CREDIT_SCORE_API_URL as string | undefined;
const ADDR_RE = /^[GC][A-Z2-7]{55}$/;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

let toastT: number | undefined;
function toast(msg: string, err = false) {
  const el = $("toast");
  el.className = err ? "err" : "";
  el.textContent = msg;
  el.classList.add("show");
  window.clearTimeout(toastT);
  toastT = window.setTimeout(() => el.classList.remove("show"), 4000);
}

interface Wrapped {
  wallet: string | null; walletShort: string | null; year: number; verified: boolean; shared?: boolean;
  score: number; tier: string; path: string | null;
  onStellarSince: string | null; walletAgeYears: number | null;
  totals: { thisYear: number; allTime: number; activeDays: number; protocols: number; protocolsAllTime: number };
  topProtocols: { name: string; label: string; count: number }[];
  categories: { name: string; label: string; count: number }[];
  busiestMonth: { month: string; label: string; count: number } | null;
  repayments: number;
  headline: string; blurbs: string[];
}

let current: Wrapped | null = null;
let ownerAddr: string | null = null;  // the FULL address, only when the viewer generated their own card
let shareToken: string | null = null; // opaque token for the current card (minted lazily on share)

const nf = (n: number) => n.toLocaleString("en-US");

function setStatus(s: string) { $("status").textContent = s; }

function populateYears() {
  const sel = $<HTMLSelectElement>("year");
  const now = new Date().getUTCFullYear();
  for (let y = now; y >= now - 2; y--) {
    const o = document.createElement("option");
    o.value = String(y); o.textContent = String(y);
    sel.appendChild(o);
  }
}

function render(w: Wrapped) {
  current = w;
  $("wc-year").textContent = String(w.year);
  $("wc-headline").textContent = w.headline;
  $("wc-score").textContent = String(w.score);
  $("wc-tier").textContent = w.tier;
  $("wc-addr").textContent = w.walletShort || (w.wallet ? short(w.wallet) : "");

  const since = w.onStellarSince
    ? `On Stellar since ${new Date(w.onStellarSince).toLocaleDateString("en-US", { month: "short", year: "numeric" })}`
    : "New to Stellar DeFi";
  $("wc-since").textContent = since;

  // Stat tiles — pick the strongest few, always four for a tidy 2×2.
  const tiles: { n: string; k: string }[] = [
    { n: nf(w.totals.thisYear), k: `actions in ${w.year}` },
    { n: nf(w.totals.protocols), k: "protocols used" },
    { n: nf(w.totals.activeDays), k: "active days" },
    w.repayments > 0
      ? { n: nf(w.repayments), k: "loans repaid" }
      : w.busiestMonth
        ? { n: w.busiestMonth.label, k: "busiest month" }
        : { n: nf(w.totals.allTime), k: "actions all-time" },
  ];
  $("wc-grid").innerHTML = tiles.map((t) => `<div class="wc-stat"><div class="n">${t.n}</div><div class="k">${t.k}</div></div>`).join("");

  // Top protocols as chips.
  const chips = w.topProtocols.slice(0, 5).map((p) => `<span class="wc-chip">${p.label}</span>`).join("");
  $("wc-chips").innerHTML = chips || `<span class="wc-chip">No DeFi activity yet</span>`;

  const vbadge = $("wc-verified");
  vbadge.hidden = !w.verified;

  // Verify (sign) only makes sense for the OWNER viewing their own classic G-address — never on a shared
  // card (where we don't even have the full address). NB: .btn sets display:inline-flex, which overrides
  // the [hidden] attribute, so toggle display directly instead of el.hidden.
  const showVerify = !w.verified && w.shared !== true && !!ownerAddr && isGAddress(ownerAddr);
  $("btn-verify").style.display = showVerify ? "" : "none";

  $("card-wrap").hidden = false;
}

async function generate(addr: string) {
  const a = addr.trim().toUpperCase();
  if (!ADDR_RE.test(a)) { toast("Enter a valid Stellar address (G… or C…).", true); return; }
  if (!API) { toast("Score API isn't configured.", true); return; }
  const year = $<HTMLSelectElement>("year").value;
  setStatus("Wrapping…");
  $<HTMLButtonElement>("btn-gen").disabled = true;
  try {
    const res = await fetch(`${API.replace(/\/$/, "")}/wrapped?wallet=${encodeURIComponent(a)}&year=${encodeURIComponent(year)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data && data.error ? data.error : "Could not build your Wrapped.");
    ownerAddr = a;        // the viewer owns/entered this address → eligible to mint a share token + verify
    shareToken = null;    // invalidate any previous card's token
    render(data as Wrapped);
    setStatus("");
    // Deliberately do NOT write the wallet into the address bar: that would make the browser URL (and
    // anything copied from it) carry the exact address. Deep links with ?wallet still WORK on load
    // (people can construct them on purpose); we just never generate one automatically — and sharing
    // uses an opaque token, never the address.
  } catch (e) {
    setStatus("");
    toast((e as Error).message || "Something went wrong.", true);
  } finally {
    $<HTMLButtonElement>("btn-gen").disabled = false;
  }
}

// Open a shared card from an opaque token (?s=…). The response has the full address redacted, so the
// viewer only ever sees the shortened form — and can't mint a new token or verify (not their wallet).
async function loadFromShare(id: string) {
  if (!API) { toast("Score API isn't configured.", true); return; }
  setStatus("Loading shared card…");
  try {
    const res = await fetch(`${API.replace(/\/$/, "")}/wrapped/s/${encodeURIComponent(id)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data && data.error ? data.error : "This Wrapped link is invalid or expired.");
    ownerAddr = null;     // viewing someone else's card
    shareToken = id;      // the current share URL already encodes this card
    render(data as Wrapped);
    const sel = $<HTMLSelectElement>("year");
    if ([...sel.options].some((o) => o.value === String((data as Wrapped).year))) sel.value = String((data as Wrapped).year);
    setStatus("");
  } catch (e) {
    setStatus("");
    toast((e as Error).message || "Couldn't load that card.", true);
  }
}

// Resolve the URL to share. NEVER contains the raw address: it either reuses the opaque token this card
// was opened with, or mints a fresh one for the owner's card (/wrapped/share → encrypted token). Falls
// back to the generic page only if there's nothing to share.
async function getShareUrl(): Promise<string> {
  const base = location.origin + location.pathname;
  if (shareToken) return `${base}?s=${encodeURIComponent(shareToken)}`;
  if (ownerAddr && current && API) {
    try {
      const res = await fetch(`${API.replace(/\/$/, "")}/wrapped/share?wallet=${encodeURIComponent(ownerAddr)}&year=${encodeURIComponent(current.year)}`);
      const data = await res.json();
      if (res.ok && data && data.id) { shareToken = data.id as string; return `${base}?s=${encodeURIComponent(shareToken)}`; }
    } catch { /* fall through to generic */ }
  }
  return base;
}

function shareText(): string {
  if (!current) return "";
  const bits = current.blurbs.slice(0, 2).join(" · ");
  return `My LCRD Wrapped ${current.year}: ${current.headline} — score ${current.score}/100 (tier ${current.tier}). ${bits}. Built from my on-chain Stellar footprint 👇`;
}

// --- Save as PNG -----------------------------------------------------------------------------------
// Render the card to a canvas at 2× (1080×1350, a 4:5 social-friendly portrait) and download it. Drawn
// from the data (not a DOM screenshot) so it's crisp and deterministic — and the same routine can later
// run server-side (node-canvas) for the OG preview image.
const DISPLAY_FONT = '"Bricolage Grotesque", system-ui, sans-serif';
const SANS_FONT = '"IBM Plex Sans", system-ui, sans-serif';
const MONO_FONT = '"IBM Plex Mono", ui-monospace, monospace';

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const words = text.split(" ");
  const lines: string[] = [];
  let line = "";
  for (const w of words) {
    const t = line ? line + " " + w : w;
    if (ctx.measureText(t).width > maxW && line) { lines.push(line); line = w; }
    else line = t;
  }
  if (line) lines.push(line);
  return lines;
}

async function drawCard(w: Wrapped): Promise<HTMLCanvasElement> {
  // Make sure the webfonts are actually available to the canvas before we draw.
  try {
    await Promise.all([
      (document as any).fonts.load('800 150px "Bricolage Grotesque"'),
      (document as any).fonts.load('700 48px "Bricolage Grotesque"'),
      (document as any).fonts.load('600 28px "IBM Plex Sans"'),
      (document as any).fonts.load('500 30px "IBM Plex Sans"'),
      (document as any).fonts.load('700 34px "IBM Plex Mono"'),
    ]);
    await (document as any).fonts.ready;
  } catch { /* fall back to system fonts */ }

  const W = 1080, H = 1350, pad = 72, innerW = W - pad * 2;
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d")!;

  // Background: base linear + two radial glows (mirrors the CSS card).
  const lin = ctx.createLinearGradient(0, 0, W * 0.4, H);
  lin.addColorStop(0, "#06221C"); lin.addColorStop(0.5, "#0A3329"); lin.addColorStop(1, "#06211B");
  ctx.fillStyle = lin; ctx.fillRect(0, 0, W, H);
  const g1 = ctx.createRadialGradient(W * 0.85, -H * 0.1, 0, W * 0.85, -H * 0.1, W * 0.95);
  g1.addColorStop(0, "rgba(39,179,147,0.55)"); g1.addColorStop(1, "rgba(39,179,147,0)");
  ctx.fillStyle = g1; ctx.fillRect(0, 0, W, H);
  const g2 = ctx.createRadialGradient(-W * 0.1, H * 1.1, 0, -W * 0.1, H * 1.1, W);
  g2.addColorStop(0, "rgba(12,110,91,0.75)"); g2.addColorStop(1, "rgba(12,110,91,0)");
  ctx.fillStyle = g2; ctx.fillRect(0, 0, W, H);
  // Faint dot grid.
  ctx.fillStyle = "rgba(255,255,255,0.05)";
  for (let y = 40; y < H; y += 40) for (let x = 40; x < W; x += 40) { ctx.beginPath(); ctx.arc(x, y, 1.4, 0, 7); ctx.fill(); }

  const ink = "#EAFBF4", sub = "rgba(234,251,244,0.72)", faint = "rgba(234,251,244,0.6)";

  // Brand mark + "LCRD Wrapped" (left), year (right).
  ctx.fillStyle = "rgba(255,255,255,0.14)";
  roundRect(ctx, pad, 78, 40, 40, 11); ctx.fill();
  ctx.strokeStyle = "#fff"; ctx.lineWidth = 4; ctx.lineCap = "round";
  ctx.beginPath(); ctx.arc(pad + 20, 20 + 78, 11, Math.PI * 1.15, Math.PI * 1.9); ctx.stroke();
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = ink; ctx.font = `800 38px ${DISPLAY_FONT}`; ctx.textAlign = "left";
  ctx.fillText("LCRD Wrapped", pad + 56, 108);
  ctx.fillStyle = "rgba(234,251,244,0.8)"; ctx.font = `700 34px ${MONO_FONT}`; ctx.textAlign = "right";
  ctx.fillText(String(w.year), W - pad, 108);

  // Verified pill (optional).
  if (w.verified) {
    ctx.font = `600 24px ${SANS_FONT}`;
    const label = "✓ Verified"; const tw = ctx.measureText(label).width;
    const pw = tw + 36, px = W - pad - pw, py = 128;
    ctx.fillStyle = "rgba(159,230,212,0.16)"; roundRect(ctx, px, py, pw, 44, 22); ctx.fill();
    ctx.fillStyle = "#9FE6D4"; ctx.textAlign = "left"; ctx.fillText(label, px + 18, py + 30);
  }

  // Headline (wraps).
  ctx.textAlign = "left"; ctx.fillStyle = ink; ctx.font = `800 70px ${DISPLAY_FONT}`;
  const hl = wrapLines(ctx, w.headline, innerW).slice(0, 2);
  let y = 236;
  for (const ln of hl) { ctx.fillText(ln, pad, y); y += 80; }

  // Subline.
  ctx.fillStyle = sub; ctx.font = `500 30px ${SANS_FONT}`;
  const since = w.onStellarSince
    ? `On Stellar since ${new Date(w.onStellarSince).toLocaleDateString("en-US", { month: "short", year: "numeric" })}`
    : "New to Stellar DeFi";
  ctx.fillText(since, pad, y); y += 70;

  // Score + tier.
  const scoreBaseline = y + 150;
  ctx.fillStyle = ink; ctx.font = `800 170px ${DISPLAY_FONT}`;
  const scoreStr = String(w.score);
  ctx.fillText(scoreStr, pad, scoreBaseline);
  const sw = ctx.measureText(scoreStr).width;
  ctx.fillStyle = faint; ctx.font = `700 48px ${MONO_FONT}`;
  ctx.fillText("/ 100", pad + sw + 22, scoreBaseline);
  ctx.textAlign = "right";
  ctx.fillStyle = "#9FE6D4"; ctx.font = `800 96px ${DISPLAY_FONT}`;
  ctx.fillText(w.tier, W - pad, scoreBaseline - 6);
  ctx.fillStyle = faint; ctx.font = `500 24px ${MONO_FONT}`;
  ctx.fillText("LCRD TIER", W - pad, scoreBaseline + 32);
  ctx.textAlign = "left";
  y = scoreBaseline + 70;

  // Stat tiles (2×2).
  const tiles = [
    { n: nf(w.totals.thisYear), k: `actions in ${w.year}` },
    { n: nf(w.totals.protocols), k: "protocols used" },
    { n: nf(w.totals.activeDays), k: "active days" },
    w.repayments > 0 ? { n: nf(w.repayments), k: "loans repaid" }
      : w.busiestMonth ? { n: w.busiestMonth.label, k: "busiest month" }
        : { n: nf(w.totals.allTime), k: "actions all-time" },
  ];
  const gap = 24, tileW = (innerW - gap) / 2, tileH = 150;
  tiles.forEach((t, i) => {
    const tx = pad + (i % 2) * (tileW + gap);
    const ty = y + Math.floor(i / 2) * (tileH + gap);
    ctx.fillStyle = "rgba(255,255,255,0.06)"; roundRect(ctx, tx, ty, tileW, tileH, 16); ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.10)"; ctx.lineWidth = 1; roundRect(ctx, tx, ty, tileW, tileH, 16); ctx.stroke();
    ctx.fillStyle = ink; ctx.font = `800 52px ${DISPLAY_FONT}`; ctx.fillText(String(t.n), tx + 30, ty + 76);
    ctx.fillStyle = sub; ctx.font = `500 28px ${SANS_FONT}`; ctx.fillText(t.k, tx + 30, ty + 116);
  });
  y += tileH * 2 + gap + 56;

  // Protocol chips (wrap to two rows max).
  ctx.font = `600 28px ${SANS_FONT}`;
  let cx = pad, cy = y, rows = 1;
  for (const p of w.topProtocols.slice(0, 6)) {
    const tw = ctx.measureText(p.label).width, cw = tw + 44, ch = 56;
    if (cx + cw > W - pad && cx > pad) { if (rows >= 2) break; cx = pad; cy += ch + 14; rows++; }
    ctx.fillStyle = "rgba(159,230,212,0.12)"; roundRect(ctx, cx, cy, cw, ch, 28); ctx.fill();
    ctx.strokeStyle = "rgba(159,230,212,0.22)"; ctx.lineWidth = 1; roundRect(ctx, cx, cy, cw, ch, 28); ctx.stroke();
    ctx.fillStyle = "#C7F3E7"; ctx.fillText(p.label, cx + 22, cy + 37);
    cx += cw + 14;
  }

  // Footer.
  ctx.fillStyle = faint; ctx.font = `500 26px ${MONO_FONT}`; ctx.textAlign = "left";
  ctx.fillText(w.walletShort || "", pad, H - pad);
  ctx.font = `600 26px ${SANS_FONT}`; ctx.textAlign = "right";
  ctx.fillText("stellar.lcrd.fi", W - pad, H - pad);

  return cv;
}

async function saveImage() {
  if (!current) return;
  const btn = $<HTMLButtonElement>("btn-save");
  btn.disabled = true;
  try {
    const cv = await drawCard(current);
    await new Promise<void>((resolve) => {
      cv.toBlob((blob) => {
        if (!blob) { toast("Couldn't render the image.", true); resolve(); return; }
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `lcrd-wrapped-${current!.year}.png`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        toast("Image saved.");
        resolve();
      }, "image/png");
    });
  } catch {
    toast("Couldn't save the image.", true);
  } finally {
    btn.disabled = false;
  }
}

// --- wiring ---
populateYears();

$("btn-gen").addEventListener("click", () => generate($<HTMLInputElement>("addr").value));
$<HTMLInputElement>("addr").addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Enter") generate($<HTMLInputElement>("addr").value); });

const doConnect = async () => {
  try {
    const addr = await connectWallet();
    $<HTMLInputElement>("addr").value = addr;
    $("walletLbl").textContent = short(addr);
    await generate(addr);
  } catch { toast("Wallet connection cancelled.", true); }
};
$("btn-connect").addEventListener("click", doConnect);
$("walletBtn").addEventListener("click", doConnect);

$("btn-share").addEventListener("click", async () => {
  const btn = $<HTMLButtonElement>("btn-share");
  btn.disabled = true;
  try {
    const url = await getShareUrl();
    const intent = `https://twitter.com/intent/tweet?text=${encodeURIComponent(shareText())}&url=${encodeURIComponent(url)}`;
    window.open(intent, "_blank", "noopener");
  } finally { btn.disabled = false; }
});

$("btn-save").addEventListener("click", saveImage);

$("btn-copy").addEventListener("click", async () => {
  try {
    const url = await getShareUrl();
    await navigator.clipboard.writeText(url);
    toast(ownerAddr || shareToken ? "Share link copied — opens your card, no address in the URL." : "Link copied.");
  } catch { toast("Couldn't copy the link.", true); }
});

$("btn-verify").addEventListener("click", async () => {
  if (!current || !ownerAddr) return;
  const btn = $<HTMLButtonElement>("btn-verify");
  btn.disabled = true;
  try {
    const ok = await proveOwnership(ownerAddr);
    if (ok) {
      current.verified = true;
      $("wc-verified").hidden = false;
      btn.style.display = "none"; // .btn overrides [hidden]; hide via display
      toast("Ownership verified ✓");
    } else {
      toast("Signature didn't match this address.", true);
    }
  } catch {
    toast("Verification cancelled.", true);
  } finally {
    btn.disabled = false;
  }
});

// Load logic: a shared link (?s=<token>) opens that card via the opaque token (preferred, no address in
// the URL). A ?wallet= deep link still works for people who build one deliberately.
const params = new URLSearchParams(location.search);
const qShare = params.get("s");
const qAddr = (params.get("wallet") || "").toUpperCase();
const qYear = params.get("year");
if (qYear) { const sel = $<HTMLSelectElement>("year"); if ([...sel.options].some((o) => o.value === qYear)) sel.value = qYear; }
if (qShare) { loadFromShare(qShare); }
else if (ADDR_RE.test(qAddr)) { $<HTMLInputElement>("addr").value = qAddr; generate(qAddr); }
