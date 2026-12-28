/** Mock tool front page: every variant of one idea side by side, in the real panel. */
import { ideas } from './ideas';
import { syncPanel } from './sync-panels';

const params = new URLSearchParams(location.search);
const select = (id: string) => document.getElementById(id) as HTMLSelectElement;
const ideaSelect = select('idea');
ideaSelect.add(new Option('None (the panel today)', ''));
for (const idea of ideas) ideaSelect.add(new Option(idea.title, idea.id));
for (const id of ['idea', 'scenario', 'theme', 'open', 'mark', 'sync', 'zoom', 'width']) {
  const wanted = params.get(id);
  if (wanted && [...select(id).options].some((o) => o.value === wanted)) select(id).value = wanted;
  // Linking takes effect at once; reloading would lose the place being compared.
  select(id).addEventListener('change', id === 'sync' ? saveChoices : render);
}

const panels = () => [...document.querySelectorAll('iframe')];
const linked = () => select('sync').value === '1';

function saveChoices() {
  const query = new URLSearchParams();
  for (const id of ['idea', 'scenario', 'theme', 'open', 'mark', 'sync', 'zoom', 'width']) query.set(id, select(id).value);
  history.replaceState(null, '', `?${query}`);
  return query;
}

function render() {
  const query = saveChoices();
  const idea = ideas.find((i) => i.id === ideaSelect.value);
  const cards = [{ id: 'none', title: 'Today', note: 'The panel as it is now.' }, ...(idea?.variants ?? [])].map((variant) => {
    const card = document.createElement('section');
    const title = document.createElement('h2');
    title.textContent = variant.title;
    const note = document.createElement('p');
    note.textContent = variant.note;
    const frame = document.createElement('iframe');
    frame.title = variant.title;
    const zoom = Number(select('zoom').value);
    frame.width = String(Number(select('width').value) * zoom);
    frame.height = String(720 * zoom);
    const src = new URLSearchParams(query);
    src.set('variant', variant.id);
    frame.src = `/panel.html?${src}`;
    frame.addEventListener('load', () => syncPanel(frame, panels, linked));
    card.append(title, note, frame);
    return card;
  });
  document.getElementById('panels')!.replaceChildren(...cards);
}

render();
