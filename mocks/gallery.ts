/** Mock tool front page: every variant of one idea side by side, in the real panel. */
import { ideas } from './ideas';

const params = new URLSearchParams(location.search);
const select = (id: string) => document.getElementById(id) as HTMLSelectElement;
const ideaSelect = select('idea');
for (const idea of ideas) ideaSelect.add(new Option(idea.title, idea.id));
for (const id of ['idea', 'scenario', 'theme', 'open', 'width']) {
  const wanted = params.get(id);
  if (wanted && [...select(id).options].some((o) => o.value === wanted)) select(id).value = wanted;
  select(id).addEventListener('change', render);
}

function render() {
  const query = new URLSearchParams();
  for (const id of ['idea', 'scenario', 'theme', 'open', 'width']) query.set(id, select(id).value);
  history.replaceState(null, '', `?${query}`);
  const idea = ideas.find((i) => i.id === ideaSelect.value)!;
  const cards = [{ id: 'none', title: 'Today', note: 'The panel as it is now.' }, ...idea.variants].map((variant) => {
    const card = document.createElement('section');
    const title = document.createElement('h2');
    title.textContent = variant.title;
    const note = document.createElement('p');
    note.textContent = variant.note;
    const frame = document.createElement('iframe');
    frame.title = variant.title;
    frame.width = select('width').value;
    const src = new URLSearchParams(query);
    src.set('variant', variant.id);
    frame.src = `/panel.html?${src}`;
    card.append(title, note, frame);
    return card;
  });
  document.getElementById('panels')!.replaceChildren(...cards);
}

render();
