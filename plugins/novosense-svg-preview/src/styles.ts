export const css = `
.nsvp-frame,.nsvp-modal {
  color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-1);
  border:1px solid var(--dsw-alias-border-l1); border-radius:12px;
  box-sizing:border-box; min-width:0; max-width:100%; overflow-wrap:anywhere
}
.nsvp-frame { width:100%; margin-block:8px; container-type:inline-size }
.nsvp-tools {
  display:flex; flex-wrap:wrap; gap:4px; align-items:center; padding:6px;
  font-size:.8125rem; line-height:1.45; border-bottom:1px solid var(--dsw-alias-border-l1)
}
.nsvp-tools button {
  appearance:none; background:transparent; color:inherit; border:0; border-radius:6px;
  padding:5px 8px; font:inherit; min-height:32px; max-width:100%; cursor:pointer
}
.nsvp-tools button[aria-pressed=true] { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-brand-primary) }
@media (hover:hover) { .nsvp-tools button:hover { background:var(--dsw-alias-interactive-bg-hover) } }
.nsvp-tools button:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:-2px }
.nsvp-paper { display:grid; place-items:center; min-width:0; background:#fff; border-radius:0 0 11px 11px }
.nsvp-paper[data-dark=true] { background:#181b21 }
.nsvp-paper img { display:block; width:100%; min-width:0; height:auto; object-fit:contain; max-height:min(55vh,560px) }
.nsvp-modal { padding:0; width:min(94vw,1600px); max-height:calc(94dvh - var(--dsh-frame-top-clearance,0px)); margin:auto; overflow:auto }
.nsvp-modal::backdrop { background:color-mix(in srgb,CanvasText 38%,transparent) }
.nsvp-modal .nsvp-paper img { height:75dvh; max-height:75dvh }
.nsvp-message { color:var(--dsw-alias-label-secondary); font-size:.8125rem; line-height:1.5; padding:6px 10px }
@container (max-width:390px) { .nsvp-tools button { flex:1 0 auto; min-height:36px } }
`
