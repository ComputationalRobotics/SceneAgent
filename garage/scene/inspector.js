import { createGaragePicker } from './picking.js';

async function load(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`Could not load ${path} (HTTP ${response.status})`);
  return response;
}

async function loadOwners() {
  const buffer = await (await load('./owners.bin.gz')).arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new Uint16Array(buffer);
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint16Array(await new Response(stream).arrayBuffer());
}

function textNode(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function describe(value) {
  return typeof value === 'string' ? value.replaceAll('_', ' ') : Array.isArray(value) ? value.join(', ') : value;
}

export async function attachGarageInspector(viewer, canvas) {
  // The stock viewer invents a moving camera track for scans with no animation.
  // Inspection starts with a stationary camera; orbit, pan and zoom remain live.
  const { config, state, events } = viewer.global;
  config.noanim = true;
  state.animationPaused = true;
  const startOrbit = () => { state.cameraMode = 'orbit'; };
  if (state.loaded) startOrbit();
  else events.once('firstFrame', startOrbit);
  document.body.insertAdjacentHTML('beforeend', `
    <div id="garage-tools" aria-label="Garage annotation controls">
      <div id="garage-bar">
        <input type="search" id="garage-search" aria-label="Find an annotated object" placeholder="Find an object" disabled>
        <button type="button" id="garage-colors" aria-pressed="false" disabled>Object colors</button>
        <button type="button" id="garage-reset" disabled>Reset view</button>
      </div>
      <div id="garage-results" aria-label="Matching objects" hidden></div>
      <p id="garage-status" role="status">Loading object annotations…</p>
    </div>
    <aside id="garage-card" aria-label="Object properties" hidden>
      <header><h2></h2><button type="button" id="garage-close">Close</button></header>
      <dl></dl><div id="garage-parts"></div>
    </aside>
    <div id="garage-hover" hidden></div>`);
  const el = id => document.getElementById(id);
  const tools = el('garage-tools'), card = el('garage-card'), chip = el('garage-hover');
  const search = el('garage-search'), colors = el('garage-colors'), reset = el('garage-reset');
  const results = el('garage-results'), status = el('garage-status');
  for (const area of [tools, card]) {
    for (const event of ['pointerdown','pointerup','wheel','keydown','keyup']) {
      area.addEventListener(event, e => e.stopPropagation());
    }
  }
  try {
    const [catalog, anchors, owners] = await Promise.all([
      load('./objects.json').then(r => r.json()), load('./anchors.json').then(r => r.json()), loadOwners()
    ]);
    if (owners.length !== catalog.sourceRows || !Array.isArray(catalog.objects)) throw new Error('Object map does not match scan');
    const objects = catalog.objects;
    const picker = await createGaragePicker(viewer, owners);
    // Single taps inspect a splat. Keep the touch controller for drag and pinch
    // but do not also run SuperSplat’s independent single-tap navigation action.
    const navigation = viewer.inputController?._navInteraction;
    if (navigation) events.off('mobileTap', navigation._onMobileTap);
    const byAnchor = new Map();
    const searchable = [];
    objects.forEach((item, index) => {
      if (!item) return;
      if (item.anchorId && anchors[item.anchorId]) {
        byAnchor.set(item.anchorId,index);
        searchable.push({index, words:[item.name,item.material,item.id].join(' ').toLowerCase()});
      }
    });
    let selected = 0, hovered = 0, labels = false, selectionVersion = 0, hoverPoint = null;
    const refresh = () => picker.display({ labels, selected, hovered });

    function clearHover() {
      hoverPoint = null;
      delete chip.dataset.owner;
      if (hovered) { hovered = 0; refresh(); }
      chip.hidden = true;
    }
    function clearCard() {
      selectionVersion++;
      selected = 0;
      card.hidden = true;
      delete card.dataset.owner;
      refresh();
    }
    function showObject(index, focus) {
      selectionVersion++;
      const item = objects[index];
      if (!item) { clearCard(); return; }
      selected = index;
      clearHover();
      refresh();
      card.querySelector('h2').textContent = item.name;
      card.dataset.owner = String(index);
      const fields = card.querySelector('dl');
      fields.replaceChildren();
      const field = (label, value) => {
        if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) return;
        fields.append(textNode('dt',label),textNode('dd',describe(value)));
      };
      field('Material',item.material); field('Behavior',item.behavior); field('Mounting',item.mounting);
      field('Allowed motion',item.allowedMotion);
      field('Source Gaussians',Number(item.sourceRows).toLocaleString());
      field('Selection',item.kind);
      addPhysicalFields(item,field);
      const partsArea = el('garage-parts');
      partsArea.replaceChildren();
      if (item.evidence) {
        const evidence = document.createElement('details');
        evidence.append(textNode('summary','Source evidence'),textNode('p',item.evidence));
        partsArea.append(evidence);
      }
      if (item.parts?.length) {
        const details = document.createElement('details');
        details.append(textNode('summary',`Parts (${item.parts.length})`));
        const list = document.createElement('ul');
        for (const part of item.parts) {
          list.append(textNode('li',[part.name,part.material,part.motion].filter(Boolean).map(describe).join(' · ')));
        }
        details.append(list); partsArea.append(details);
      }
      card.hidden = false;
      results.hidden = true;
      if (focus && item.anchorId && anchors[item.anchorId]) picker.focus(anchors[item.anchorId]);
    }
    function filter() {
      const query = search.value.trim().toLowerCase();
      results.replaceChildren();
      if (!query) { results.hidden = true; return; }
      let count = 0;
      for (const record of searchable) {
        if (!record.words.includes(query)) continue;
        const button = textNode('button',objects[record.index].name);
        button.type = 'button';
        button.dataset.owner = String(record.index);
        button.addEventListener('click',() => { showObject(record.index,true); search.blur(); });
        results.append(button);
        if (++count === 30) break;
      }
      if (!count) results.append(textNode('p','No matching object with a saved camera view.'));
      results.hidden = false;
    }
    search.addEventListener('input',filter);
    search.addEventListener('focus',filter);
    search.addEventListener('keydown',e => {
      if (e.key === 'Escape') { results.hidden = true; search.blur(); }
      if (e.key === 'Enter') results.querySelector('button')?.click();
      if (e.key === 'ArrowDown') { e.preventDefault(); results.querySelector('button')?.focus(); }
    });
    el('garage-close').addEventListener('click',clearCard);
    colors.addEventListener('click',() => {
      labels = !labels; colors.setAttribute('aria-pressed',String(labels)); refresh();
    });
    reset.addEventListener('click',() => {
      search.value = ''; results.hidden = true; clearCard(); clearHover(); picker.reset();
    });
    document.addEventListener('keydown',e => {
      if (e.key === 'Escape') { results.hidden = true; clearCard(); clearHover(); }
    });

    const point = e => {
      const bounds = canvas.getBoundingClientRect();
      return { x:(e.clientX-bounds.left)/bounds.width, y:(e.clientY-bounds.top)/bounds.height,
        clientX:e.clientX, clientY:e.clientY };
    };
    let pending = null, working = false, generation = 0, down = null;
    async function sampleHover() {
      if (working || !pending) return;
      const here = pending, request = generation;
      pending = null; working = true;
      try {
        const index = await picker.pick(here.x,here.y);
        if (request !== generation || down) return;
        if (!objects[index]) { clearHover(); return; }
        hovered = index; hoverPoint = here; chip.dataset.owner = String(index); refresh();
        chip.textContent = objects[index].name;
        chip.hidden = false;
        chip.style.left = Math.max(0,Math.min(innerWidth-chip.offsetWidth-4,here.clientX+12))+'px';
        chip.style.top = Math.max(0,Math.min(innerHeight-chip.offsetHeight-4,here.clientY+14))+'px';
      } finally {
        working = false;
        if (pending) setTimeout(sampleHover,60);
      }
    }
    function cancelHover() { generation++; pending = null; clearHover(); }
    function cancelPress() {
      selectionVersion++;
      down = null;
      cancelHover();
    }
    const near = (a, b, tolerance) => Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY) <= tolerance;
    canvas.addEventListener('pointermove',e => {
      if (down || e.buttons || e.pointerType !== 'mouse') return;
      pending = point(e); generation++; sampleHover();
    });
    canvas.addEventListener('pointerleave',cancelHover);
    canvas.addEventListener('wheel',cancelHover,{passive:true});
    // Capture before the camera controller can move the viewpoint or capture
    // the pointer. The owner under a displayed hover is already a GPU result.
    document.addEventListener('pointerdown',e => {
      if (down) { cancelPress(); return; } // A second contact belongs to a two-finger gesture.
      if (e.target !== canvas || !e.isPrimary || e.button !== 0) return;
      const start = point(e);
      const shown = e.pointerType === 'mouse' && hoverPoint && near(start,hoverPoint,2) ? hovered : 0;
      const token = ++selectionVersion;
      results.hidden = true;
      cancelHover();
      down = { id:e.pointerId, start, token, shown, dragged:false,
        picked:shown ? null : picker.pick(start.x,start.y).catch(() => 0) };
    },true);
    document.addEventListener('pointermove', e => {
      if (down && e.pointerId === down.id && !near(down.start,e,6)) down.dragged = true;
    },true);
    document.addEventListener('pointercancel', e => {
      if (down?.id === e.pointerId) cancelPress();
    },true);
    document.addEventListener('pointerup',async e => {
      if (!down || down.id !== e.pointerId) return;
      const press = down;
      down = null;
      if (press.dragged || !near(press.start,e,6)) return;
      const index = press.shown || await press.picked;
      if (press.token === selectionVersion) showObject(index,false);
    },true);
    window.addEventListener('blur',cancelPress);
    window.addEventListener('pagehide',e => { if (!e.persisted) picker.destroy(); },{once:true});
    search.disabled = colors.disabled = reset.disabled = false;
    status.hidden = true;
    tools.dataset.ready = 'true';
    window.garagePicker = picker;
    const initial = byAnchor.get(new URL(location.href).searchParams.get('object'));
    if (initial) showObject(initial,true);
  } catch (error) {
    status.textContent = 'Object annotations could not load. Reload the viewer to retry.';
    console.error('Garage annotations',error);
  }
}

function addPhysicalFields(item, field) {
  // The catalog stores physical estimates separately from source observations.
  for (const [name, value] of Object.entries(item.properties || {})) {
    if (typeof value === 'number' || typeof value === 'string') field(name.replaceAll('_',' '),value);
  }
}
