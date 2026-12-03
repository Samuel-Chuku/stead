// A page that is still loading looks like the page it will become: its label and title at once, a
// READING lamp naming what is happening, and quiet outlines where its panels will sit. No shimmer: the
// outlines step in once (the house's hard-edged motion) and the lamp blinks; under reduced motion both
// are still. `step()` updates the lamp's words as the work moves on (wallet code, then the contract).

export type LoadingShape = "board" | "position" | "borrow" | "form";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The outlines for each kind of page (blocks of the page's real layout, by row). */
const SHAPES: Record<LoadingShape, string> = {
  // the live board: annunciator bar, then gauge beside the ladder, then the stewards' rack
  board: `<div class="st-ghost-row"><i class="st-ghost" style="--h:44px"></i></div>
    <div class="st-ghost-row st-ghost-split"><i class="st-ghost" style="--h:300px"></i><div class="st-ghost-col">${'<i class="st-ghost" style="--h:44px"></i>'.repeat(5)}</div></div>
    <div class="st-ghost-row st-ghost-grid">${'<i class="st-ghost" style="--h:96px"></i>'.repeat(4)}</div>`,
  // a position screen: a wide header, the four figures, the actions
  position: `<div class="st-ghost-row"><i class="st-ghost" style="--h:40px"></i></div>
    <div class="st-ghost-row st-ghost-grid">${'<i class="st-ghost" style="--h:84px"></i>'.repeat(4)}</div>
    <div class="st-ghost-row st-ghost-buttons">${'<i class="st-ghost" style="--h:44px"></i>'.repeat(4)}</div>`,
  // the borrow page: the chain tiles, then the two cards beside the position
  borrow: `<div class="st-ghost-row st-ghost-tiles">${'<i class="st-ghost" style="--h:44px"></i>'.repeat(6)}</div>
    <div class="st-ghost-row st-ghost-split st-ghost-split--side"><div class="st-ghost-col"><i class="st-ghost" style="--h:180px"></i><i class="st-ghost" style="--h:200px"></i></div><div class="st-ghost-col"><i class="st-ghost" style="--h:56px"></i><div class="st-ghost-grid">${'<i class="st-ghost" style="--h:84px"></i>'.repeat(4)}</div><i class="st-ghost" style="--h:44px"></i></div></div>`,
  form: `<div class="st-ghost-row"><i class="st-ghost" style="--h:120px"></i></div><div class="st-ghost-row"><i class="st-ghost" style="--h:200px"></i></div>`,
};

export function loadingHtml(o: { label: string; title?: string; lede?: string; step: string; shape: LoadingShape }): string {
  return `<section class="st-panel st-page st-loading" aria-busy="true">
    <div class="st-label">${esc(o.label)}</div>
    ${o.title ? `<h1 class="st-page-title st-loading-title">${esc(o.title)}</h1>` : ""}
    ${o.lede ? `<p class="st-loading-lede">${esc(o.lede)}</p>` : ""}
    <p class="st-reading" role="status"><span class="st-reading-lamp" aria-hidden="true"></span><span data-loading-step>${esc(o.step.toUpperCase())}</span></p>
    <div class="st-ghosts" aria-hidden="true">${SHAPES[o.shape]}</div>
  </section>`;
}

/** Change the lamp's words while the page keeps loading (no-op once the page has replaced it). */
export function loadingStep(root: ParentNode, step: string) {
  const el = root.querySelector<HTMLElement>("[data-loading-step]");
  if (el) el.textContent = step.toUpperCase();
}
