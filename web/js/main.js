// Router and app wiring.

import { api, toast } from './api.js';
import { Engine } from './engine.js';
import { Library } from './library.js';
import { SingView } from './sing.js';
import { Editor } from './editor.js';
import { SingersView } from './singers.js';

const engine = new Engine();
let status = null;

const views = {
  library: { el: document.getElementById('view-library') },
  sing: { el: document.getElementById('view-sing') },
  edit: { el: document.getElementById('view-edit') },
  singers: { el: document.getElementById('view-singers') },
};
views.library.ctrl = new Library(views.library.el, { status: () => status });
views.sing.ctrl = new SingView(views.sing.el, engine);
views.edit.ctrl = new Editor(views.edit.el, engine);
views.singers.ctrl = new SingersView(views.singers.el);

window.karaoke = { views, engine }; // a handle for debugging from the browser console

let current = null;

async function route() {
  const [, name = '', id] = location.hash.replace(/^#/, '').split('/');
  const next = name === 'sing' && id ? 'sing' : name === 'edit' && id ? 'edit' : name === 'singers' || (name === 'singer' && id) ? 'singers' : 'library';
  if (current) {
    await views[current].ctrl.hide();
    views[current].el.hidden = true;
  }
  current = next;
  views[next].el.hidden = false;
  document.body.dataset.view = next;
  await views[next].ctrl.show(next === 'singers' && name === 'singers' ? null : id);
}

async function boot() {
  try {
    status = await api.status();
  } catch {
    toast('The karaoke server is not responding. Start it with: node server/server.js', 'error');
  }
  window.addEventListener('hashchange', route);
  route();
}

boot();
