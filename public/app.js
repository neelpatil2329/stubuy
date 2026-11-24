const get = id => document.getElementById(id);
import { categories, colleges, itemConditions } from './marketplace-options.js';

const mainCategories = ['Electronics', 'Books', 'Stationery', 'Clothes', 'Sports Equipment'];
const moreCategories = categories.filter(category => !mainCategories.includes(category));
const menuIcons = {
  'All products': '▦', Electronics: '💻', Books: '📚', Stationery: '✏️', Clothes: '👕',
  'Sports Equipment': '🏸', 'Bicycles & Accessories': '🚲', 'Hostel & Home': '🏠',
  Furniture: '🪑', 'Kitchen & Appliances': '🍳', 'Lab & Engineering': '🧪',
  'Art & Craft': '🎨', 'Musical Instruments': '🎸', Gaming: '🎮',
  'Bags & Accessories': '🎒', Other: '📦', Cart: '🛒', Inbox: '💬',
  Orders: '🧾', 'My listings': '🏷️', 'Post a listing': '➕', 'Admin · All listings': '🛡️', About: 'ⓘ',
};
const storageKey = 'retrade.preview.v1';
const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const samples = [
  { id: 'sample-headphones', title: 'Wireless headphones', description: 'Bluetooth headphones with a charging cable.', college: 'Delhi University', category: 'Electronics', price: 1450 },
  { id: 'sample-notes', title: 'Sketchbook and markers', description: 'An unused A4 sketchbook with a set of fine-tip markers.', college: 'Mumbai University', category: 'Stationery', price: 350 },
  { id: 'sample-jacket', title: 'Denim jacket', description: 'Size M. Lightly worn, with two front pockets.', college: 'Delhi University', category: 'Clothes', price: 800 },
].map(item => ({ ...item, seller: item.id, sellerName: 'StuBuy demo', photos: [] }));

function load() {
  try { return JSON.parse(localStorage.getItem(storageKey)); } catch { return null; }
}
let data = load() ?? { accounts: [], listings: [], orders: [], chats: [], cart: [], user: null };
let sharedListings = [];
let cloudListings = [];
let user = null;
let registration;
let accountEmail;
let notificationHistory = [];
let alertTimer;
let smsRequired = false;
let afterRegistration;
let accountLoading = true;
let accountVersion = 0;
let activity = { chats: [], orders: [], alerts: [] };
let activityRequest;

const initialView = new URLSearchParams(location.search).get('view');
let view = { name: ['orders', 'admin', 'about'].includes(initialView) ? initialView : 'browse' };
let adminDashboard;
let adminOffset = 0;
let adminTab = 'listings';
let adminSearches = {};
let adminRequest = 0;
let editingListing;
let category = '';
let pending;
let photoIndex = 0;
const production = document.body.dataset.stubuyEnvironment === 'production';
const inventory = () => production ? cloudListings : [...cloudListings, ...sharedListings, ...data.listings, ...samples];
const product = id => inventory().find(item => item.id === id);
const activeUser = () => user;
const available = id => !product(id)?.sold && !product(id)?.reserved && !data.orders.some(order => order.items.some(item => item.id === id));
const canBuy = item => !(item.id.startsWith('legacy-') && activeUser()?.startsWith('cloud-user-')) && available(item.id) && (!activeUser() || item.seller !== activeUser());

function save(changes) {
  const next = { ...data, ...changes };
  localStorage.setItem(storageKey, JSON.stringify(next));
  data = next;
}
function notice(message = '') { get('notice').textContent = message; }
function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}
function button(text, action, className) {
  const element = node('button', text, className);
  element.type = 'button';
  element.addEventListener('click', () => run(action));
  return element;
}
async function run(action) {
  try { await action(); } catch (error) { notice(error.message || 'Something went wrong.'); }
}
function go(name, details = {}) {
  if (view.name === 'admin' && name !== 'admin') {
    adminRequest++;
    editingListing = undefined;
  }
  view = { name, ...details };
  notice();
  render();
  if (activeUser()?.startsWith('cloud-user-')) {
    if (name === 'posted') run(loadMyListings);
    if (name === 'notifications') run(loadNotifications);
  }
}

async function loadMyListings() {
  const current = view;
  try {
    const listings = await api('cloud-auth/my-listings?offset=' + (current.offset ?? 0));
    if (view !== current) return;
    if (!listings.length && current.offset) return go('posted', { offset: current.offset - 25 });
    current.listings = listings;
  } catch (error) {
    if (view !== current) return;
    current.listingsError = error.message;
  }
  render();
}

async function loadNotifications() {
  const current = view;
  const history = await activityApi('notifications');
  if (view !== current) return;
  notificationHistory = history;
  render();
}

function isReceivedOrder(item) {
  return item && 'cloud-user-' + item.seller === activeUser();
}
function requireAccount(action) {
  if (activeUser()) {
    if (activeUser().startsWith('cloud-user-') && !registration) {
      afterRegistration = action;
      return go('profile');
    }
    return action();
  }
  pending = action;
  get('auth-error').textContent = '';
  get('auth-dialog').showModal();
}
function photo(item, index = 0) {
  if (!item.photos[index]) return node('div', 'No photo', 'placeholder');
  const image = node('img');
  image.src = item.photos[index];
  image.alt = item.title + ' · photo ' + (index + 1);
  return image;
}
function college(item) { return item.college || 'College unavailable'; }
function listingAttribution(item) {
  const seller = item.sellerName || 'StuBuy member';
  return node('p', 'Posted by ' + seller + ' · ' + college(item), 'listing-attribution');
}
function card(item, ownListing = false) {
  const article = node('article');
  const link = button('', () => {
    photoIndex = 0;
    go('product', { id: item.id, ownListing: ownListing ? item : undefined });
  }, 'product-card');
  link.append(photo(item));
  const details = node('div', undefined, 'card-details');
  const availability = item.sold ? 'Sold' : item.reserved ? 'Reserved' : available(item.id) ? 'Available' : 'Sold';
  const summary = node('div', undefined, 'card-summary');
  summary.append(node('strong', money.format(item.price), 'card-price'),
    node('span', availability, 'listing-state listing-state-' + availability.toLowerCase()));
  const condition = item.condition || 'Condition not specified';
  const photoCount = item.photos.length > 1 ? ' · ' + item.photos.length + ' photos' : '';
  details.append(node('h3', item.title), summary, listingAttribution(item),
    node('p', condition + photoCount, 'card-condition'));
  link.append(details);
  article.append(link);
  return article;
}
function options(select, values, emptyLabel) {
  const previous = select.value;
  select.replaceChildren();
  if (emptyLabel) select.add(new Option(emptyLabel, ''));
  values.forEach(value => select.add(new Option(value, value)));
  if (Array.from(select.options).some(option => option.value === previous)) select.value = previous;
}
function campusKey(name) {
  return (name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(/^national institute of technology\b/, 'nit')
    .replace(/^indian institute of technology\b/, 'iit');
}

function browse() {
  const query = get('search').value.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const items = inventory();
  const collegeFilter = get('college-filter');
  const profileCampus = activeUser() ? campusKey(registration?.college) : '';
  collegeFilter.options[1].disabled = !profileCampus;
  collegeFilter.title = profileCampus ? '' : 'Sign in and complete your profile to filter by your college';
  if (!profileCampus) collegeFilter.value = 'all';
  const campus = collegeFilter.value === 'mine' ? profileCampus : '';
  const sort = get('sort').value;
  const matches = items.filter(item => {
    const searchable = [item.title, item.description, item.category, item.college].join(' ').toLowerCase();
    return (item.cloud || available(item.id)) && (!category || item.category === category) && (!campus || campusKey(item.college) === campus)
      && query.every(word => searchable.includes(word));
  });
  if (sort !== 'new') matches.sort((a, b) => sort === 'low' ? a.price - b.price : b.price - a.price);
  get('category-title').textContent = category || 'All listings';
  get('results').replaceChildren(...(matches.length ? matches.map(item => card(item)) : [node('p', 'No listings match your search.')]));
}
function showProduct(page, item) {
  if (!item) { page.append(node('p', 'Listing unavailable.')); return; }
  const detail = node('div', undefined, 'detail');
  const gallery = node('div', undefined, 'gallery');
  gallery.append(photo(item, photoIndex));
  if (item.photos.length > 1) {
    const picker = node('div', undefined, 'actions gallery-thumbnails');
    item.photos.forEach((_, index) => {
      const control = button('', () => { photoIndex = index; render(); });
      control.append(photo(item, index));
      control.setAttribute('aria-label', 'Show photo ' + (index + 1));
      control.setAttribute('aria-pressed', String(index === photoIndex));
      picker.append(control);
    });
    gallery.append(picker);
  }
  const info = node('div');
  info.append(node('p', item.category, 'muted'), node('h1', item.title), listingAttribution(item),
    node('strong', money.format(item.price), 'price'), node('p', 'Condition · ' + (item.condition || 'Not specified')), node('p', item.description));
  const actions = node('div', undefined, 'actions');
  if (canBuy(item)) {
    actions.append(button(data.cart.includes(item.id) ? 'View cart' : 'Add to cart', () => {
      if (data.cart.includes(item.id)) return go('cart');
      save({ cart: [...data.cart, item.id] });
      render();
      notice('Added to your cart.');
    }), button('Buy now', () => go('checkout', { ids: [item.id] }), 'primary'));
  }
  if (!available(item.id)) info.append(node('p', item.reserved ? 'This item is reserved.' : 'This item has been sold.'));
  if (!(item.id.startsWith('legacy-') && activeUser()?.startsWith('cloud-user-')) && item.seller && item.seller !== activeUser()) {
    actions.append(button('Message seller', () => requireAccount(() => openChat(item))));
  }

  if (item.cloud && item.seller !== activeUser()) {
    actions.append(button('Report listing', () => requireAccount(async () => {
      const reason = window.prompt('Why are you reporting this listing?');
      if (reason === null) return;
      if (!reason.trim() || reason.length > 500) throw new Error('Enter a report reason of up to 500 characters.');
      await api('cloud-auth/report-listing', { id: item.id.slice(6), reason });
      notice('Report submitted.');
    })));
  }  info.append(actions);
  detail.append(gallery, info);
  page.append(detail);
}
function cartRows(page, ids, removable) {
  const items = ids.map(product).filter(Boolean);
  for (const item of items) {
    const row = node('div', undefined, 'row');
    const label = item.title + ' · ' + money.format(item.price);
    row.append(node('span', label + (canBuy(item) ? '' : ' · Unavailable')));
    if (removable) row.append(button('Remove', () => {
      save({ cart: data.cart.filter(id => id !== item.id) });
      render();
    }));
    page.append(row);
  }
  return items.filter(canBuy);
}
function checkout(page, ids) {
  page.append(node('h1', 'Checkout'));
  const items = cartRows(page, ids, false);
  if (!items.length || items.length !== ids.length) { page.append(node('p', 'Your selection contains unavailable items.')); return; }
  const cloud = items.filter(item => item.cloud);
  if (cloud.length && cloud.length !== items.length) {
    page.append(node('p', 'Check out cloud listings separately from sample or local listings.'),
      button('Back to cart', () => go('cart')));
    return;
  }
  const total = items.reduce((sum, item) => sum + item.price, 0);
  page.append(node('p', 'Total ' + money.format(total)));
  const methods = node('fieldset', undefined, 'stack payment-methods');
  if (cloud.length && total > 0) {
    methods.append(node('legend', 'Payment options'));
    const choices = [['cod', 'Cash on delivery (COD) (pay directly to the owner when you are collecting the item)']];
    if (!production) choices.unshift(['razorpay', 'UPI / online payment via Razorpay']);
    for (const [value, label] of choices) {
      const choice = node('input');
      Object.assign(choice, { type: 'radio', name: 'payment-method', value, checked: value === choices[0][0] });
      const option = node('label');
      option.append(choice, document.createTextNode(' ' + label));
      methods.append(option);
    }
    page.append(methods, node('p', production ? 'The seller accepts first. Pay in cash when you receive the item.' : 'The seller accepts first. Then pay online in Orders or pay in cash when you receive the item.'));
  } else {
    page.append(node('p', cloud.length ? 'This reserves the item. No payment is needed.' : 'Preview order. No payment will be collected.'));
  }
  let placing = false;
  page.append(button('Place order', () => requireAccount(async () => {
    if (placing) return;
    if (items.some(item => !canBuy(item))) { render(); notice('An item is unavailable for this account.'); return; }
    if (cloud.length) {
      placing = true;
      try {
        const method = methods.querySelector('input:checked')?.value ?? (production ? 'cod' : 'razorpay');
        await api('cloud-auth/activity/order', { ids: ids.map(id => id.slice(6)), ...(method === 'cod' && { method }) });
        cloud.forEach(item => { item.reserved = true; });
        save({ cart: data.cart.filter(id => !ids.includes(id)) });
        go('orders');
        notice('Order placed. Awaiting seller confirmation.');
        await refreshActivity();
      } finally {
        placing = false;
      }
      return;
    }
    const shared = items.filter(item => item.id.startsWith('legacy-'));
    if (shared.length) {
      await api('activity/order', { ids: shared.map(item => Number(item.id.slice(7))) });
      shared.forEach(item => { item.sold = true; });
    }
    const demo = items.filter(item => !shared.includes(item));
    save({
      orders: demo.length ? [{ id: crypto.randomUUID(), buyer: activeUser(), total: demo.reduce((sum, item) => sum + item.price, 0), items: demo }, ...data.orders] : data.orders,
      cart: data.cart.filter(id => !ids.includes(id)),
    });
    go('orders');
    notice('Order placed.');
    await refreshActivity();
  }), 'primary'));
}
async function openChat(item) {
  if (item.cloud) {
    const chat = await activityApi('chat', { id: item.id.slice(6) });
    await refreshActivity();
    go('inbox', { id: chat.id });
    return;
  }
  if (item.id.startsWith('legacy-')) {
    const chat = await api('activity/chat', { id: Number(item.id.slice(7)) });
    await refreshActivity();
    go('inbox', { id: chat.id });
    return;
  }
  if (item.seller === activeUser()) { notice('This is your listing.'); return; }
  const existing = data.chats.find(chat => chat.productId === item.id && chat.buyer === activeUser());
  if (existing) return go('inbox', { id: existing.id });
  const id = crypto.randomUUID();
  save({ chats: [{ id, productId: item.id, title: item.title, buyer: activeUser(), seller: item.seller, messages: [] }, ...data.chats] });
  go('inbox', { id });
}
function protectedPage(page, text, action) {
  if (accountLoading) { page.append(node('p', 'Checking your sign-in…')); return; }
  page.append(node('p', text), button('Sign in or register', () => requireAccount(action), 'primary'));
}
const chatDate = new Intl.DateTimeFormat('en-IN', {
  weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
});
const chatTime = new Intl.DateTimeFormat('en-IN', {
  hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
});

function inbox(page) {
  page.append(node('h1', 'Inbox'));
  if (!activeUser()) return protectedPage(page, 'Sign in to see your conversations.', () => go('inbox'));
  const chats = [...activity.chats, ...data.chats.filter(chat => [chat.buyer, chat.seller].includes(activeUser()))];
  if (!chats.length) {
    page.append(node('p', 'No conversations yet. Open a listing to message its seller.', 'workspace-empty'));
    return;
  }
  const people = new Map();
  for (const chat of chats) {
    const peer = activity.participants?.[chat.id];
    const key = peer?.key ?? (chat.buyer === activeUser() ? chat.seller : chat.buyer) ?? chat.id;
    if (!people.has(key)) {
      people.set(key, { name: peer?.name || 'StuBuy member ' + (peer?.id ?? key.slice(-6)),
        code: peer?.id ?? key.slice(-6), chats: [], messages: [] });
    }
    const person = people.get(key);
    person.chats.push(chat);
    chat.messages.forEach((message, index) => person.messages.push({
      message, order: peer?.messageIds?.[index] ?? index, chatId: chat.id,
      sentAt: peer?.messageTimes?.[index] ?? message.sentAt,
    }));
  }
  const conversations = [...people.values()];
  for (const person of conversations) {
    person.messages.sort((a, b) => a.order - b.order);
    person.latest = person.messages.at(-1);
    person.unread = activity.alerts.filter(alert => alert.kind === 'message'
      && person.chats.some(chat => chat.id === alert.target));
  }
  conversations.sort((a, b) => (b.latest?.order ?? 0) - (a.latest?.order ?? 0));
  const selected = conversations.find(person => person.chats.some(chat => chat.id === view.id));
  const nameFor = person => conversations.some(other => other !== person && other.name === person.name)
    ? person.name + ' · ' + person.code : person.name;
  const fromMe = message => (message.from ?? 'user-' + message.sender) === activeUser();
  const threads = node('nav', undefined, 'chat-threads');
  threads.setAttribute('aria-label', 'Conversations');
  for (const person of conversations) {
    const name = nameFor(person);
    const thread = button(undefined, async () => {
      go('inbox', { id: person.latest?.chatId ?? person.chats[0].id });
      for (const alert of person.unread) await markNotificationRead(alert);
      if (person.unread.length) { render(); await refreshActivity(); }
    }, 'chat-thread');
    if (selected === person) thread.setAttribute('aria-current', 'true');
    const avatar = node('span', Array.from(name)[0].toUpperCase(), 'chat-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    thread.append(avatar, node('strong', name));
    if (person.unread.length) {
      thread.setAttribute('aria-label', name + ', ' + person.unread.length + ' unread');
      thread.append(node('span', undefined, 'chat-unread'));
    }
    threads.append(thread);
  }
  if (!selected) {
    page.append(threads);
    return;
  }
  const chat = selected.chats.find(item => item.id === view.id);
  const name = nameFor(selected);
  const back = button('‹ Back to inbox', () => go('inbox'), 'chat-back');
  const panel = node('section', undefined, 'chat-panel');
  panel.dataset.thread = chat.id;
  const heading = node('div', undefined, 'chat-heading');
  const avatar = node('span', Array.from(name)[0].toUpperCase(), 'chat-avatar');
  avatar.setAttribute('aria-hidden', 'true');
  heading.append(avatar, node('h2', name));
  const messages = node('div', undefined, 'messages');
  messages.setAttribute('aria-label', 'Conversation messages');
  if (!selected.messages.length) messages.append(node('p', 'Send a message to start the conversation.', 'chat-empty'));
  const today = chatDate.format(new Date());
  const yesterday = chatDate.format(Date.now() - 86_400_000);
  let previousDay;
  for (const { message, sentAt } of selected.messages) {
    const date = sentAt ? new Date(sentAt) : null;
    const hasTime = date && Number.isFinite(date.getTime());
    if (hasTime) {
      const day = chatDate.format(date);
      if (day !== previousDay) {
        const separator = node('div', day === today ? 'Today' : day === yesterday ? 'Yesterday' : day, 'chat-date');
        messages.append(separator);
        previousDay = day;
      }
    }
    const mine = fromMe(message);
    const bubble = node('div', undefined, 'message' + (mine ? ' message-mine' : ''));
    bubble.append(node('strong', mine ? 'You' : name), node('p', message.text));
    if (hasTime) {
      const time = node('time', chatTime.format(date), 'message-time');
      time.dateTime = date.toISOString();
      time.title = chatDate.format(date) + ' · ' + chatTime.format(date) + ' IST';
      bubble.append(time);
    }
    messages.append(bubble);
  }
  const form = node('form', undefined, 'chat-composer');
  const input = node('input');
  input.name = 'message';
  input.required = true;
  input.maxLength = 500;
  input.placeholder = view.arrangePickup ? 'Suggest a pickup time and place' : 'Write a message';
  input.setAttribute('aria-label', 'Message');
  const send = node('button', 'Send', 'primary');
  form.append(input, send);
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      if (!input.value.trim()) return;
      if (activity.chats.includes(chat)) {
        send.disabled = true;
        try {
          await activityApi('message', { id: chat.id, text: input.value });
          input.value = '';
          await refreshActivity();
        } finally { send.disabled = false; }
        return;
      }
      const updated = { ...chat, messages: [...chat.messages, {
        from: activeUser(), text: input.value.trim(), sentAt: new Date().toISOString(),
      }] };
      save({ chats: data.chats.map(item => item.id === chat.id ? updated : item) });
      render();
    });
  });
  panel.append(heading, messages, form);
  page.append(back, panel);
}

const orderDate = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });

function orderFact(details, label, value) {
  const fact = node('div');
  fact.append(node('dt', label), node('dd', value));
  details.append(fact);
}
function field(form, label, input, name) {
  input.name = name;
  input.required = true;
  const wrapper = node('label', label);
  wrapper.append(input);
  form.append(wrapper);
}
function listingCollegeField(form, initialCollege) {
  const search = node('input');
  Object.assign(search, { type: 'text', placeholder: 'Search or choose a college', maxLength: 100,
    autocomplete: 'off', id: 'listing-college', name: 'college', required: true });
  const picker = node('div', undefined, 'college-picker');
  const label = node('label', 'Your college');
  label.htmlFor = search.id;
  const menu = node('div', undefined, 'college-options');
  menu.id = 'listing-college-options';
  menu.hidden = true;
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', 'College options');
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('aria-controls', menu.id);
  search.setAttribute('aria-expanded', 'false');
  picker.append(label, search, menu);
  form.append(picker);

  const normalize = value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const directory = colleges.map(([name, aliases = '']) => ({
    name, searchable: normalize(name + ' ' + aliases),
  })).sort((a, b) => a.name.localeCompare(b.name));
  const known = directory.find(({ name }) => normalize(name) === normalize(initialCollege));
  let selected = known?.name ?? initialCollege;
  let active = -1;
  search.value = selected;

  function closeOptions() {
    menu.hidden = true;
    search.setAttribute('aria-expanded', 'false');
    search.removeAttribute('aria-activedescendant');
    active = -1;
  }
  function choose(value) {
    selected = search.value = value;
    search.setCustomValidity('');
    closeOptions();
  }
  function showOptions() {
    const query = search.value.trim();
    const terms = selected ? [] : normalize(query).split(' ').filter(Boolean);
    const matches = directory.filter(({ searchable }) => terms.every(term => searchable.includes(term)))
      .map(({ name }) => ({ value: name, label: name }));
    if (query && !directory.some(({ name }) => normalize(name) === normalize(query))) {
      matches.push({ value: query, label: 'Use “' + query + '”' });
    }
    menu.replaceChildren(...matches.map(({ label: text, value }, index) => {
      const option = node('div', text, 'college-option');
      option.id = menu.id + '-' + index;
      option.dataset.value = value;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(value === selected));
      return option;
    }));
    menu.hidden = false;
    menu.scrollTop = 0;
    search.setAttribute('aria-expanded', 'true');
    search.removeAttribute('aria-activedescendant');
    active = -1;
  }
  search.addEventListener('focus', showOptions);
  search.addEventListener('click', () => { if (menu.hidden) showOptions(); });
  search.addEventListener('blur', closeOptions);
  search.addEventListener('input', () => {
    selected = '';
    search.setCustomValidity(search.value.trim() ? 'Select your college from the options.' : '');
    showOptions();
  });
  menu.addEventListener('mousedown', event => event.preventDefault());
  menu.addEventListener('click', event => {
    const option = event.target.closest('.college-option');
    if (option) choose(option.dataset.value);
  });
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !menu.hidden) {
      event.preventDefault();
      closeOptions();
    }
    if (event.key === 'Enter' && !menu.hidden) {
      event.preventDefault();
      const option = menu.children[active];
      if (option) choose(option.dataset.value);
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (menu.hidden) showOptions();
      menu.children[active]?.classList.remove('college-option-active');
      const step = event.key === 'ArrowDown' ? 1 : -1;
      active = active < 0 && step < 0 ? menu.children.length - 1
        : Math.max(0, Math.min(menu.children.length - 1, active + step));
      const option = menu.children[active];
      if (!option) return;
      option.classList.add('college-option-active');
      option.scrollIntoView({ block: 'nearest' });
      search.setAttribute('aria-activedescendant', option.id);
    }
  });
  return () => selected;
}

async function readPhoto(file) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 2_000_000) {
    throw new Error('Use JPG, PNG or WebP images up to 2 MB each.');
  }
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = node('canvas');
    const scale = Math.min(1, 1000 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/webp', 0.75);
  } finally { bitmap.close(); }
}
function postListing(page) {
  page.append(node('h1', 'Post a listing'));
  if (!activeUser()) return protectedPage(page, 'Sign in to post an item.', () => go('post'));
  if (activeUser().startsWith('cloud-user-') && !registration) {
    page.append(button('Complete registration', () => requireAccount(() => go('post')), 'primary'));
    return;
  }
  const form = node('form', undefined, 'stack');
  const title = node('input');
  title.maxLength = 80;
  field(form, 'Product title', title, 'title');
  const description = node('textarea');
  description.maxLength = 1000;
  field(form, 'Description', description, 'description');
  const selectedCollege = listingCollegeField(form, registration?.college
    || [...cloudListings, ...sharedListings].find(item => item.seller === activeUser())?.college || '');
  const kind = node('select');
  options(kind, categories, 'Choose a category');
  field(form, 'Category', kind, 'category');
  const condition = node('select');
  options(condition, itemConditions, 'Choose a condition');
  field(form, 'Item condition', condition, 'condition');
  const price = node('input');
  Object.assign(price, { type: 'number', min: '0', max: '10000000', step: '1' });
  field(form, 'Price in rupees', price, 'price');
  const images = node('input');
  Object.assign(images, { type: 'file', multiple: true, accept: 'image/jpeg,image/png,image/webp' });
  field(form, 'Add product photos (up to 4)', images, 'photos');
  images.required = false;
  const selectedPhotos = [];
  const photoStatus = node('p');
  photoStatus.setAttribute('role', 'status');
  const photoList = node('ul');
  function showSelectedPhotos() {
    photoStatus.textContent = selectedPhotos.length + ' of 4 photos added. You can add them one at a time.';
    photoList.replaceChildren(...selectedPhotos.map((file, index) => {
      const item = node('li', file.name);
      const remove = button('Remove', () => {
        selectedPhotos.splice(index, 1);
        showSelectedPhotos();
      });
      remove.setAttribute('aria-label', 'Remove ' + file.name);
      item.append(' ', remove);
      return item;
    }));
  }
  images.addEventListener('change', () => {
    const files = Array.from(images.files);
    images.value = '';
    if (selectedPhotos.length + files.length > 4) {
      notice('You can add up to four product photos.');
      return;
    }
    selectedPhotos.push(...files);
    showSelectedPhotos();
    notice();
  });
  form.append(photoStatus, photoList);
  showSelectedPhotos();
  const submit = node('button', 'Publish listing', 'primary');
  form.append(submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(async () => {
      const college = selectedCollege();
      if (!title.value.trim() || !description.value.trim() || !college) throw new Error('Fill in all listing details.');
      if (submit.disabled) return;
      if (!selectedPhotos.length) throw new Error('Add at least one product photo.');
      const seller = activeUser();
      const listing = { id: crypto.randomUUID(), seller, title: title.value.trim(), description: description.value.trim(),
        college, category: kind.value, condition: condition.value, price: Number(price.value) };
      submit.disabled = true;
      try {
        listing.photos = await Promise.all(selectedPhotos.map(readPhoto));
        if (seller !== activeUser()) return;
        await api('cloud-auth/publish', listing);
        cloudListings = await api('cloud-listings');
        go('posted');
        notice('Listing published.');
      } finally { submit.disabled = false; }
    });
  });
  page.append(form);
}
async function refreshAdminDashboard(offset = adminOffset, search = adminSearches[adminTab] ?? '', tab = adminTab) {
  const account = activeUser();
  const request = ++adminRequest;
  const isCurrent = () => request === adminRequest && activeUser() === account && view.name === 'admin';
  try {
    const params = new URLSearchParams({ offset });
    if (search && tab === 'profiles') params.set('userQuery', search);
    if (search && tab === 'listings') params.set('q', search);
    const dashboard = await api('cloud-auth/admin/dashboard?' + params);
    if (!isCurrent()) return;
    adminDashboard = dashboard;
    adminOffset = offset;
    adminSearches[tab] = search;
    adminTab = tab;
  } catch (error) {
    if (!isCurrent()) return;
    if ([401, 403, 423].includes(error.status)) {
      adminDashboard = undefined;
      render();
    }
    throw error;
  }
  render();
}

async function openAdminTab(tab) {
  if (view.name !== 'admin') go('admin');
  editingListing = undefined;
  await refreshAdminDashboard(0, adminSearches[tab] ?? '', tab);
}

function renderAdmin(page) {
  page.append(node('h1', 'StuBuy admin'));
  if (!activeUser()) return protectedPage(page, 'Sign in with your verified admin email.', () => go('admin'));
  if (!adminDashboard) {
    const form = node('form', undefined, 'stack');
    const password = node('input');
    password.type = 'password';
    password.autocomplete = 'current-password';
    field(form, 'Admin password', password, 'password');
    const unlock = node('button', 'Unlock admin area', 'primary');
    form.append(unlock);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (unlock.disabled) return;
      unlock.disabled = true;
      const value = password.value;
      password.value = '';
      run(async () => {
        try {
          await api('cloud-auth/admin/unlock', { password: value });
          await refreshAdminDashboard(0);
        } finally { unlock.disabled = false; }
      });
    });
    page.append(form);
    return;
  }

  function moderationButton(id, hidden) {
    return button(hidden ? 'Restore listing' : 'Hide listing', async () => {
      await api('cloud-auth/admin/moderate', { id, hidden: !hidden });
      cloudListings = await api('cloud-listings');
      await refreshAdminDashboard();
      notice(hidden ? 'Listing restored.' : 'Listing hidden.');
    });
  }

  const tabs = node('nav', undefined, 'actions');
  tabs.setAttribute('aria-label', 'Admin sections');
  for (const [key, label] of [['listings', 'All listings'], ['profiles', 'Users'], ['reports', 'Reports']]) {
    const tab = button(label, () => openAdminTab(key), adminTab === key ? 'primary' : undefined);
    tab.setAttribute('aria-current', adminTab === key ? 'page' : 'false');
    tabs.append(tab);
  }
  page.append(tabs);

  async function saveListing(item, action, values = {}) {
    await api('cloud-auth/admin/listing', { id: item.id, action, ...values });
    editingListing = undefined;
    cloudListings = await api('cloud-listings');
    await refreshAdminDashboard();
    notice(action === 'remove' ? 'Listing removed from the marketplace.' : 'Listing updated.');
  }

  function listingEditor(item) {
    const form = node('form', undefined, 'stack');
    for (const [label, key, tag, max] of [['Title', 'title', 'input', 80],
      ['Description', 'description', 'textarea', 1000], ['College', 'college', 'input', 100]]) {
      const input = node(tag);
      input.value = item[key];
      input.maxLength = max;
      field(form, label, input, key);
    }
    const category = node('select');
    options(category, categories, 'Choose a category');
    category.value = item.category;
    field(form, 'Category', category, 'category');
    const price = node('input');
    Object.assign(price, { type: 'number', min: '0', max: '10000000', step: '0.01', value: item.price_paise / 100,
      readOnly: item.reserved || item.sold });
    field(form, 'Price in rupees', price, 'price');
    const submit = node('button', 'Save listing changes', 'primary');
    form.append(submit, button('Cancel edit', () => { editingListing = undefined; render(); }));
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (submit.disabled) return;
      const values = Object.fromEntries(new FormData(form));
      submit.disabled = true;
      run(async () => {
        try {
          await saveListing(item, 'edit', { title: values.title, description: values.description,
            college: values.college, category: values.category, pricePaise: Math.round(Number(values.price) * 100) });
        } finally { submit.disabled = false; }
      });
    });
    return form;
  }

  const adminSearch = adminSearches[adminTab] ?? '';
  function searchControls(placeholder, label) {
    const form = node('form', undefined, 'actions');
    const input = node('input');
    Object.assign(input, { type: 'search', maxLength: 100, value: adminSearch, placeholder });
    input.setAttribute('aria-label', label);
    form.append(input, node('button', 'Search'));
    if (adminSearch) form.append(button('Clear search', () => {
      editingListing = undefined;
      return refreshAdminDashboard(0, '');
    }));
    form.addEventListener('submit', event => {
      event.preventDefault();
      editingListing = undefined;
      run(() => refreshAdminDashboard(0, input.value.trim()));
    });
    return form;
  }

  if (adminTab === 'reports') {
    page.append(node('h2', 'Open reports'));
    if (!adminDashboard.reports.length) page.append(node('p', 'No open reports on this page.'));
    for (const report of adminDashboard.reports) {
      const row = node('div', undefined, 'row');
      const details = node('div');
      details.append(node('strong', report.listings.title), node('p', report.reason));
      row.append(details, moderationButton(report.listing_id, report.listings.hidden));
      page.append(row);
    }
  } else if (adminTab === 'profiles') {
    page.append(node('h2', 'Users'), searchControls('Search by name or phone number', 'Search users by name or phone number'));
    if (!adminDashboard.profiles.length) page.append(node('p', adminSearch ? 'No matching users.' : 'No users on this page.'));
    for (const item of adminDashboard.profiles) {
      const row = node('div', undefined, 'row');
      row.append(node('span', item.display_name + ' · ' + item.college), node('span', item.phone));
      page.append(row);
    }
  } else {
    const searchForm = searchControls('Search by title, description, college or category', 'Search all listings');
    searchForm.append(button('Close listings', () => openAdminTab('profiles')));
    page.append(searchForm);
    if (!adminDashboard.listings.length) page.append(node('p', adminSearch ? 'No matching listings.' : 'No listings on this page.'));
    for (const item of adminDashboard.listings) {
      const row = node('div', undefined, 'row');
      const details = node('div');
      details.append(node('strong', item.title), node('p', item.college + ' · ' + item.category + ' · ' + money.format(item.price_paise / 100)));
      row.append(details);
      const actions = node('div', undefined, 'actions');
      if (item.removed_at) {
        actions.append(node('span', 'Removed'));
      } else {
        actions.append(button('Edit listing', () => { editingListing = item.id; render(); }),
          moderationButton(item.id, item.hidden),
          button('Remove listing', async () => {
            if (window.confirm('Remove this listing from the marketplace? Existing orders and messages will be kept.')) {
              await saveListing(item, 'remove');
            }
          }));
      }
      row.append(actions);
      page.append(row);
      if (editingListing === item.id && !item.removed_at) page.append(listingEditor(item));
    }
  }

  const paging = node('div', undefined, 'actions');
  if (adminOffset) paging.append(button('Previous page', () => refreshAdminDashboard(adminOffset - 25)));
  if (adminDashboard[adminTab].length === 25) {
    paging.append(button('Next page', () => refreshAdminDashboard(adminOffset + 25)));
  }
  page.append(paging);
}
function renderPage(page) {
  switch (view.name) {
    case 'about': {
      page.append(node('h1', 'About StuBuy'));
      const card = node('div', undefined, 'workspace-empty');
      const contact = node('p', 'For queries or emergencies, call ');
      const phone = node('a', '8421020533');
      phone.href = 'tel:+918421020533';
      contact.append(phone, '.');
      card.append(node('strong', 'Developed by Kartikey Patil'),
        node('p', 'National Institute of Technology Calicut'), contact);
      const terms = node('section', undefined, 'workspace-empty marketplace-terms');
      terms.append(node('h2', 'Marketplace terms'));
      const rules = [
        ['Item condition', 'StuBuy connects buyers and sellers. Sellers are responsible for accurately describing their items and disclosing known defects. Inspect the item before paying or confirming receipt. Raise damage, missing parts, or differences from the listing with the seller.'],
        ['Order price and payment', 'The amount shown in your StuBuy order is the price for that order. Sellers should honour it. If a seller asks for a higher price, you can decline the handover and report the issue. For Cash on Delivery, pay the seller directly when you collect the item.'],
        ['Off-site deals', 'Keep your order and messages on StuBuy so you have a record. Private arrangements made outside StuBuy are between the people making them. Avoid sending advance payments or sharing verification codes.'],
        ['Reporting problems', 'Use Report listing for misleading, prohibited, or suspicious listings. For an order dispute or safety concern, contact StuBuy using the number above and share the relevant order or listing details. Arrange pickups in a public place.'],
        ['Responsibility and your rights', 'To the extent permitted by law, StuBuy and its developer are not responsible for damage to items sold by users, losses from private off-site deals, or a seller requesting a different price. Your rights and remedies under applicable law still apply, as do any legal duties of StuBuy and its developer.'],
      ];
      for (const [heading, content] of rules) {
        terms.append(node('h3', heading), node('p', content));
      }
      page.append(card, terms);
      break;
    }
    case 'admin':
      renderAdmin(page);
      break;
    case 'profile':
      page.append(node('h1', 'My profile'));
      if (!activeUser()) {
        protectedPage(page, 'Sign in to view your profile.', () => go('profile'));
        break;
      }
      if (accountEmail) page.append(node('p', 'Verified email · ' + accountEmail));
      if (activeUser().startsWith('cloud-user-') && (!registration || view.editProfile)) {
        const editing = Boolean(registration);
        const form = node('form', undefined, 'stack');
        for (const [label, name, type] of [['Name', 'name', 'text'], ['College', 'college', 'text'], ['Phone number', 'phone', 'tel']]) {
          const input = node('input');
          input.type = type;
          input.maxLength = type === 'tel' ? 25 : 100;
          input.value = registration?.[name] ?? '';
          field(form, label, input, name);
        }
        if (smsRequired) {
          const sendCode = button('Send SMS code', async () => {
            const phone = form.elements.phone;
            if (!phone.reportValidity()) return;
            sendCode.disabled = true;
            try {
              await api('cloud-auth/registration/sms', { phone: phone.value });
              notice('SMS code requested. Enter it to verify your phone number.');
              form.elements.code.focus();
            } finally {
              sendCode.disabled = false;
            }
          });
          form.append(sendCode);
          const smsCode = node('input');
          smsCode.inputMode = 'numeric';
          smsCode.autocomplete = 'one-time-code';
          smsCode.maxLength = 10;
          field(form, 'SMS verification code', smsCode, 'code');
          if (editing) {
            const phone = form.elements.phone;
            const toggleSms = () => {
              const changed = phone.value.trim() !== registration.phone;
              sendCode.hidden = smsCode.parentElement.hidden = !changed;
              smsCode.disabled = !changed;
            };
            phone.addEventListener('input', toggleSms);
            toggleSms();
          }
        }
        const submit = node('button', editing ? 'Save changes' : 'Complete registration', 'primary');
        form.append(submit);
        if (editing) form.append(button('Cancel edit', () => go('profile')));
        form.addEventListener('submit', event => {
          event.preventDefault();
          if (submit.disabled) return;
          submit.disabled = true;
          const account = activeUser();
          run(async () => {
            try {
              const profile = await api(editing ? 'cloud-auth/profile' : 'cloud-auth/registration', Object.fromEntries(new FormData(form)));
              if (account !== activeUser()) return;
              registration = profile;
              if (editing) {
                go('profile');
                notice('Profile updated.');
                return;
              }
              const setup = await api('cloud-auth/registration');
              if (account !== activeUser()) return;
              registration = setup.profile;
              const next = afterRegistration;
              afterRegistration = undefined;
              if (next) await next();
              else go('profile');
            } finally { submit.disabled = false; }
          });
        });
        page.append(node('p', smsRequired ? 'Verify new phone numbers by SMS. Your phone number is private to you and StuBuy administrators.' : 'Your phone number is private to you and StuBuy administrators.'), form,
          button('Sign out', signOut));
        break;
      }
      if (registration) {
        page.append(node('p', 'Name · ' + registration.name), node('p', 'College · ' + registration.college),
          node('p', 'Phone number · ' + (registration.phone || 'Unavailable')),
          button('Edit profile', () => go('profile', { editProfile: true }), 'primary'));
      }
      page.append(button('My listings', () => go('posted')), button('Sign out', signOut));
      break;
    case 'product':
      page.append(button('Back to listings', () => go(view.ownListing ? 'posted' : 'browse')));
      showProduct(page, view.ownListing ?? product(view.id));
      break;
    case 'cart': {
      page.append(node('h1', 'Cart'));
      if (!data.cart.length) page.append(node('p', 'Your cart is empty.'));
      const items = cartRows(page, data.cart, true);
      if (items.length) page.append(button('Checkout', () => go('checkout', { ids: items.map(item => item.id) }), 'primary'));
      break;
    }
    case 'checkout': checkout(page, view.ids); break;
    case 'inbox': inbox(page); break;
    case 'notifications': {
      page.append(node('h1', 'Notifications'));
      if (!activeUser()) {
        protectedPage(page, 'Sign in to see your notifications.', () => go('notifications'));
        break;
      }
      const items = [...activity.alerts.filter(alert => !notificationHistory.some(item => item.id === alert.id)), ...notificationHistory];
      if (!items.length) page.append(node('p', 'No notifications yet.'));
      for (const alert of items) {
        const row = node('div', undefined, 'row');
        const details = node('div');
        details.append(button(alert.text, () => openNotification(alert)));
        if (alert.createdAt) details.append(node('p', new Date(alert.createdAt).toLocaleString('en-IN')));
        row.append(details);
        if (!alert.readAt) row.append(button('Mark as read', async () => {
          await markNotificationRead(alert);
          await loadNotifications();
        }));
        page.append(row);
      }
      break;
    }
    case 'post': postListing(page); break;
    case 'posted': {
      page.append(node('h1', 'My listings'));
      if (!activeUser()) { protectedPage(page, 'Sign in to see your listings.', () => go('posted')); break; }
      const cloudAccount = activeUser().startsWith('cloud-user-');
      if (cloudAccount && view.listingsError) {
        page.append(node('p', view.listingsError), button('Try again', () => go('posted', { offset: view.offset })));
        break;
      }
      if (cloudAccount && !view.listings) { page.append(node('p', 'Loading your listings…')); break; }
      const listings = cloudAccount ? view.listings : sharedListings.filter(item => item.seller === activeUser());
      if (!listings.length) page.append(node('p', 'You have no listings yet.'));
      const grid = node('div', undefined, 'grid');
      for (const item of listings) {
        const listing = node('div');
        listing.append(card(item, cloudAccount));
        if (cloudAccount && item.seller === activeUser()) {
          const remove = button('Delete listing', async () => {
            if (!window.confirm('Delete this listing from StuBuy? Its order and chat history will be kept.')) return;
            remove.disabled = true;
            try {
              await api('cloud-auth/my-listings/remove', { id: item.id.slice(6) });
              cloudListings = cloudListings.filter(listing => listing.id !== item.id);
              if (view.name === 'posted') await loadMyListings();
              notice('Listing deleted.');
            } finally { remove.disabled = false; }
          });
          listing.append(remove);
        }
        grid.append(listing);
      }
      page.append(grid, button('Post a listing', () => go('post'), 'primary'));
      const offset = view.offset ?? 0;
      if (offset) page.append(button('Previous page', () => go('posted', { offset: offset - 25 })));
      if (cloudAccount && listings.length === 25) page.append(button('Next page', () => go('posted', { offset: offset + 25 })));
      break;
    }
    case 'orders': {
      page.append(node('h1', 'Orders'));
      if (!activeUser()) { protectedPage(page, 'Sign in to see your orders.', () => go('orders')); break; }
      const received = view.orderTab === 'received';
      const orderTabs = node('nav', undefined, 'order-tabs');
      orderTabs.setAttribute('aria-label', 'Order sections');
      for (const [label, orderTab] of [['My orders', 'mine'], ['Orders received', 'received']]) {
        const selected = received === (orderTab === 'received');
        const tab = button(label, () => go('orders', { orderTab }), selected ? 'primary' : undefined);
        if (selected) tab.setAttribute('aria-current', 'page');
        orderTabs.append(tab);
      }
      page.append(orderTabs);
      const orders = received ? [] : data.orders.filter(order => order.buyer === activeUser());
      const matching = activity.orders.filter(item => received ? isReceivedOrder(item) : 'cloud-user-' + item.buyer === activeUser());
      if (!orders.length && !matching.length) page.append(node('p', received ? 'You have not received any orders yet.' : 'You have not placed any orders yet.', 'workspace-empty'));
      const needsSellerResponse = item => item.status === 'pending' && !item.acceptedAt
        && !item.receivedAt && 'cloud-user-' + item.seller === activeUser();
      const priority = item => item.id === view.id ? 2 : Number(needsSellerResponse(item));
      const displayed = matching.sort((a, b) => priority(b) - priority(a));
      for (const item of displayed) {
        const row = node('article', undefined, 'order-card');
        const heading = node('div', undefined, 'order-heading');
        const summary = node('div', undefined, 'order-summary');
        const details = node('dl', undefined, 'order-facts');
        const isSeller = (item.status ? 'cloud-user-' : 'user-') + item.seller === activeUser();
        const isBuyer = item.buyer && 'cloud-user-' + item.buyer === activeUser();
        const status = item.receivedAt ? 'Completed' : { pending: item.acceptedAt ? 'Pending delivery' : 'Pending seller confirmation', paid: item.acceptedAt ? 'Pending delivery' : 'Pending seller confirmation', cancelled: { expired: 'Expired', seller_declined: 'Declined by seller', buyer_cancelled: 'Cancelled by buyer' }[item.closeReason] ?? 'Cancelled', refunded: 'Refunded' }[item.status];
        summary.append(node('h2', item.title));
        const statusColor = item.receivedAt ? 'complete' : item.status === 'cancelled' ? 'closed'
          : item.status === 'refunded' ? 'refunded' : 'pending';
        if (status) summary.append(node('span', status, 'order-status order-status-' + statusColor));
        heading.append(summary, node('strong', money.format(item.price), 'order-price'));
        row.append(heading, details);
        if (item.id === view.id) row.classList.add('order-card-target');
        if (item.status) {
          orderFact(details, 'Buyer', isBuyer ? 'You' : item.buyerName || (item.buyer ? 'StuBuy account ' + item.buyer.slice(0, 8) : 'Unavailable'));
          if (item.createdAt) orderFact(details, 'Ordered on', orderDate.format(new Date(item.createdAt)));
          const payment = { pending: 'No online payment collected', paid: 'Paid', refunded: 'Refunded', cancelled: 'No online payment collected' }[item.status];
          if (item.refundStatus === 'pending' || item.refundStatus === 'failed') {
            orderFact(details, 'Refund', item.refundStatus === 'pending' ? 'Waiting for Razorpay confirmation' : 'Failed');
          }
          if (item.paymentMethod === 'cod') {
            orderFact(details, 'Payment', 'Cash on delivery' + (!item.receivedAt && item.status === 'pending' ? ' · Due on receipt' : ''));
          } else {
            orderFact(details, 'Payment', item.paymentStarted && item.status === 'pending' ? 'Payment not completed' : payment);
          }
        }
        if (item.expiresAt) orderFact(details, 'Seller response due', orderDate.format(new Date(item.expiresAt)));
        else if (item.reminderAt) orderFact(details, 'Seller reminder', 'Scheduled for ' + orderDate.format(new Date(item.reminderAt)));
        const actions = node('div', undefined, 'actions order-actions');
        if (needsSellerResponse(item) || (isBuyer && item.status === 'pending' && !item.receivedAt)) {
          const label = isBuyer ? 'Cancel order' : 'Decline order';
          const close = button(label, () => requireAccount(async () => {
            if (!window.confirm(label + '? The listing will become available again.')) return;
            close.disabled = true;
            try {
              if (isBuyer && item.paymentStarted) {
                await api('cloud-auth/payment/cancel', { id: item.id });
              } else {
                await activityApi('close', { id: item.id, reason: isBuyer ? 'buyer_cancelled' : 'seller_declined' });
              }
              await refreshActivity();
            } finally {
              close.disabled = false;
            }
          }));
          actions.append(close);
        }
        if (needsSellerResponse(item) || (item.buyer && isSeller && !item.acceptedAt && !item.receivedAt && item.status === 'paid')) {
          const accept = button('Accept order', () => requireAccount(async () => {
            accept.disabled = true;
            const account = activeUser();
            const orderView = view;
            try {
              const chat = await activityApi('accept', { id: item.id });
              if (account !== activeUser()) return;
              if (view === orderView) go('inbox', { id: chat.id, arrangePickup: true });
              await refreshActivity();
            } finally {
              accept.disabled = false;
            }
          }), 'primary');
          actions.prepend(accept);
        }
        if (isBuyer && item.acceptedAt && !item.receivedAt && item.status === 'pending'
          && item.price > 0 && item.paymentMethod !== 'cod') {
          const control = button(item.paymentStarted ? 'Retry Razorpay payment (test)' : 'Pay with Razorpay (test)', () => requireAccount(async () => {
            const checkout = window.open('about:blank', '_blank');
            if (checkout) checkout.opener = null;
            let opened = false;
            control.disabled = true;
            try {
              const result = await api('cloud-auth/payment/start', { id: item.id });
              if (result.url && checkout && !checkout.closed) {
                checkout.location.replace(result.url);
                opened = true;
                await refreshActivity();
                notice('After checkout, return here to see the result or retry.');
                return;
              }
              checkout?.close();
              if (result.url) {
                const link = node('a', 'Open Razorpay checkout in a new tab');
                link.href = result.url;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                get('notice').replaceChildren(link);
                return;
              }
              await refreshActivity();
              notice(result.paid ? 'Test payment verified.' : 'Payment hasn’t been completed.');
            } catch (error) {
              if (!opened) checkout?.close();
              throw error;
            } finally {
              control.disabled = false;
            }
          }), 'primary');
          actions.append(control);
        }
        if (isSeller && item.payoutStatus) {
          const state = item.payoutStatus === 'simulated_settled' ? 'Simulated settlement' : 'Pending';
          orderFact(details, 'Test payout', state + ' · ' + money.format(item.payoutAmount));
          if (item.payoutStatus === 'pending' && activity.simulatePayouts) {
            const simulate = button('Simulate payout settlement', async () => {
              simulate.disabled = true;
              try {
                await api('cloud-auth/payout/simulate', { id: item.id });
                await refreshActivity();
                notice('Test payout settled in StuBuy. No money was transferred.');
              } finally { simulate.disabled = false; }
            });
            actions.append(simulate);
          }
        }
        if (isSeller && item.status === 'paid' && item.paymentMethod === 'razorpay' && !item.receivedAt
          && item.refundStatus !== 'failed') {
          const refund = button(item.refundStatus === 'pending' ? 'Resume test refund' : 'Issue full test refund', () => requireAccount(async () => {
            if (!window.confirm('Issue a full Razorpay test refund? The listing will become available after confirmation.')) return;
            refund.disabled = true;
            try {
              const result = await api('cloud-auth/refund/start', { id: item.id });
              await refreshActivity();
              notice(result.status === 'processed' ? 'Test refund confirmed.' : result.status === 'failed'
                ? 'Razorpay reported a failed refund.' : 'Waiting for Razorpay to confirm the refund.');
            } finally { refund.disabled = false; }
          }));
          actions.append(refund);
        }
        if (isBuyer && item.acceptedAt && !item.receivedAt && item.refundStatus !== 'pending' && (item.status === 'paid' || (item.status === 'pending' && (item.price === 0 || item.paymentMethod === 'cod')))) {
          const confirm = button(item.paymentMethod === 'cod' ? 'Confirm pickup' : 'Confirm received', () => requireAccount(async () => {
            confirm.disabled = true;
            try {
              await activityApi('confirm', { id: item.id });
              await refreshActivity();

            } finally { confirm.disabled = false; }
          }), 'primary');
          actions.prepend(confirm);
        }
        if (!actions.querySelector('.primary') && !item.receivedAt && ['pending', 'paid'].includes(item.status)) {
          if (isBuyer && !item.acceptedAt) row.append(node('p', 'Waiting for the seller to accept.', 'order-next'));
          if (isSeller && item.acceptedAt && item.paymentMethod === 'cod') row.append(node('p', 'Waiting for the buyer to confirm pickup.', 'order-next'));
        }
        if (actions.childElementCount) row.append(actions);
        page.append(row);
      }
      for (const order of orders) {
        const row = node('div', undefined, 'row');
        row.append(node('span', order.items.map(item => item.title).join(', ')), node('strong', money.format(order.total)));
        page.append(row);
      }
      break;
    }
  }
}
function render() {
  get('account').setAttribute('aria-label', activeUser() ? 'My profile' : 'Sign in or register');
  get('account').title = activeUser() ? 'My profile' : 'Sign in or register';
  const count = data.cart.length;
  get('cart-count').hidden = !count;
  get('cart-count').textContent = count;
  get('cart-tab').setAttribute('aria-label', count ? 'Cart, ' + count + ' items' : 'Cart');
  renderAlerts();
  const tabs = get('tabs');
  const menuButton = (label, current, action, section) => {
    const tab = button(undefined, async () => {
      get('menu').close();
      await action();
      if (view.name === 'browse') get('category-title').scrollIntoView({ block: 'start' });
    });
    const icon = node('span', menuIcons[label], 'sidebar-icon');
    icon.setAttribute('aria-hidden', 'true');
    const text = node('span', label + (section ? unreadLabel(section) : ''));
    if (section) text.dataset.menuSection = section;
    tab.append(icon, text);
    if (current) tab.setAttribute('aria-current', 'true');
    return tab;
  };
  const categoryButton = value => menuButton(value || 'All products',
    view.name === 'browse' && category === value, () => { category = value; go('browse'); });
  const categoryDisclosure = node('details', undefined, 'category-disclosure');
  categoryDisclosure.open = Boolean(tabs.querySelector('.category-disclosure')?.open)
    || (view.name === 'browse' && moreCategories.includes(category));
  const nestedCategories = node('div', undefined, 'nested-categories');
  nestedCategories.append(...moreCategories.map(categoryButton));
  categoryDisclosure.append(node('summary', 'More categories'), nestedCategories);
  tabs.replaceChildren(
    node('h3', 'Categories'),
    ...['', ...mainCategories].map(categoryButton),
    categoryDisclosure,
    node('h3', 'Your marketplace'),
    ...[['cart', 'Cart'], ['inbox', 'Inbox'], ['orders', 'Orders'], ['posted', 'My listings'], ['post', 'Post a listing']]
      .map(([name, label]) => menuButton(label, view.name === name, () => go(name), name)),
    menuButton('About', view.name === 'about', () => go('about')),
  );
  if (adminDashboard && activeUser()) {
    tabs.append(menuButton('Admin · All listings', view.name === 'admin' && adminTab === 'listings',
      () => openAdminTab('listings')));
  }
  const page = get('page');
  const previousChat = page.querySelector('.chat-panel');
  const previousMessages = previousChat?.querySelector('.messages');
  const nearEnd = previousMessages && previousMessages.scrollHeight - previousMessages.clientHeight - previousMessages.scrollTop < 35;
  page.replaceChildren();
  page.dataset.view = view.name;
  page.hidden = view.name === 'browse';
  get('browse').hidden = !page.hidden;
  if (page.hidden) browse();
  else renderPage(page);
  const nextChat = page.querySelector('.chat-panel');
  if (nextChat) {
    const messages = nextChat.querySelector('.messages');
    messages.scrollTop = previousChat?.dataset.thread === nextChat.dataset.thread && !nearEnd
      ? previousMessages.scrollTop : messages.scrollHeight;
  }
}

get('menu-toggle').addEventListener('click', () => get('menu').showModal());
get('menu-close').addEventListener('click', () => get('menu').close());
get('menu').addEventListener('click', event => {
  if (event.target === get('menu')) get('menu').close();
});
function searchProducts(scroll) {
  if (view.name !== 'browse' || scroll) {
    category = '';
    go('browse');
    get('category-title').scrollIntoView({ block: 'start' });
  } else browse();
}
get('search').addEventListener('input', () => searchProducts(false));
get('top-search').addEventListener('submit', event => {
  event.preventDefault();
  searchProducts(true);
});
get('college-filter').addEventListener('change', browse);
get('sort').addEventListener('change', browse);
document.querySelectorAll('[data-page]').forEach(tab => tab.addEventListener('click', () => {
  if (tab.dataset.page === 'browse') category = '';
  go(tab.dataset.page);
}));
async function signOut() {

  await api(activeUser()?.startsWith('cloud-user-') ? 'cloud-auth/logout' : 'logout', {});
  accountVersion++;
  user = null;

  adminDashboard = undefined;
  adminOffset = 0;
  adminTab = 'listings';
  adminSearches = {};
  editingListing = undefined;
  registration = undefined;
  accountEmail = undefined;
  notificationHistory = [];
  clearTimeout(alertTimer);
  get('alerts').replaceChildren();
  afterRegistration = undefined;
  activity = { chats: [], orders: [], alerts: [] };
  save({ cart: [] });
  go('browse');
  notice('Signed out.');
}
get('account').addEventListener('click', () => run(() => {
  if (accountLoading || activeUser()) return go('profile');
  if (!get('auth-dialog').open) return requireAccount(() => go('profile'));
}));
get('notification-bell').addEventListener('click', () => go('notifications'));
get('close-auth').addEventListener('click', () => get('auth-dialog').close());
document.querySelectorAll('[data-provider]').forEach(control => {
  control.addEventListener('click', async () => {
    control.disabled = true;
    get('auth-error').textContent = '';
    try {
      const result = await api('cloud-auth/oauth/start', { provider: control.dataset.provider });
      window.location.assign(result.url);
    } catch (failure) {
      get('auth-error').textContent = failure.message;
      control.disabled = false;
    }
  });
});
api('cloud-auth/providers').then(providers => {
  document.querySelectorAll('[data-provider]').forEach(control => {
    control.hidden = providers[control.dataset.provider] !== true;
  });
  get('social-auth').hidden = !providers.google && !providers.apple;
}).catch(() => {});
if (new URLSearchParams(window.location.search).get('auth_error') === 'oauth') {
  get('auth-error').textContent = 'Sign-in could not be completed. Try again or use your email.';
  get('auth-dialog').showModal();
  const cleanUrl = new URL(window.location.href);
  cleanUrl.searchParams.delete('auth_error');
  history.replaceState(null, '', cleanUrl);
}
get('auth-dialog').addEventListener('close', () => {
  pending = undefined;
  get('auth-form').reset();
});
get('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const error = get('auth-error');
  const action = event.submitter?.value === 'send' ? 'send' : 'verify';
  const buttons = Array.from(form.querySelectorAll('button'));
  buttons.forEach(control => { control.disabled = true; });
  error.textContent = '';
  try {
    const credentials = Object.fromEntries(new FormData(form));
    const account = await api('cloud-auth/' + action, credentials);
    if (action === 'send') {
      error.textContent = 'A verification code was sent to your email (check the spam folder if not in inbox).';
      form.elements.code.focus();
      return;
    }
    accountVersion++;
    accountLoading = false;
    user = account.id;
    refreshActivity().catch(reportActivityError);
    const next = pending;
    get('auth-dialog').close();
    render();
    const setup = await api('cloud-auth/registration');
    if (activeUser() !== account.id) return;
    registration = setup.profile;
    accountEmail = setup.email;
    smsRequired = setup.smsRequired;
    if (!registration) {
      afterRegistration = next;
      go('profile');
    } else if (next) await run(next);
  } catch (failure) {
    error.textContent = failure.message;
  } finally {
    buttons.forEach(control => { control.disabled = false; });
  }
});

async function api(path, data) {
  const response = await fetch('/api/' + path, data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'The request failed.'), { status: response.status });
  return result;
}

async function refreshListings() {
  const items = await api('listings');
  sharedListings = items.map(item => ({ ...item, id: 'legacy-' + item.id }));
}

render();
run(async () => {
  const version = accountVersion;
  try {
    const account = await api('cloud-auth/account');
    if (version === accountVersion) {
      user = account.id;
      const setup = user ? await api('cloud-auth/registration') : undefined;
      if (version !== accountVersion) return;
      registration = setup?.profile;
      accountEmail = setup?.email;
      smsRequired = setup?.smsRequired ?? false;
      refreshActivity().catch(reportActivityError);
    }
  } finally {
    accountLoading = false;
    if (version === accountVersion) render();
  }
});
run(async () => {
  await refreshListings();
  if (view.name === 'browse') browse();
});


function unreadLabel(name) {
  const kind = { inbox: 'message', orders: 'order' }[name];
  const count = activity.alerts.filter(alert => alert.kind === kind).length;
  return count ? ' (' + count + ')' : '';
}

function renderAlerts() {
  const count = activity.alerts.length;
  const badge = get('notification-count');
  badge.hidden = !count;
  badge.textContent = count > 99 ? '99+' : count;
  const bell = get('notification-bell');
  bell.setAttribute('aria-label', count ? 'Notifications, ' + count + ' unread' : 'Notifications');
  bell.title = 'Notifications';
  const unreadMessages = activity.alerts.filter(alert => alert.kind === 'message').length;
  const inboxBadge = get('inbox-count');
  inboxBadge.hidden = !unreadMessages;
  inboxBadge.textContent = unreadMessages > 99 ? '99+' : unreadMessages;
  get('inbox-tab').setAttribute('aria-label', unreadMessages ? 'Inbox, ' + unreadMessages + ' unread messages' : 'Inbox');
  for (const [section, label] of [['inbox', 'Inbox'], ['orders', 'Orders']]) {
    const text = get('tabs').querySelector('[data-menu-section="' + section + '"]');
    if (text) text.textContent = label + unreadLabel(section);
  }
}

async function markNotificationRead(alert) {
  if (alert.readAt) return;
  const account = activeUser();
  await activityApi('seen', { id: alert.id });
  if (account !== activeUser()) return;
  activity.alerts = activity.alerts.filter(item => item.id !== alert.id);
  notificationHistory = notificationHistory.map(item => item.id === alert.id ? { ...item, readAt: new Date().toISOString() } : item);
  renderAlerts();
}

async function openNotification(alert) {
  const account = activeUser();
  await markNotificationRead(alert);
  if (account !== activeUser()) return;
  get('alerts').replaceChildren();
  if (alert.kind === 'message') go('inbox', { id: alert.target });
  else {
    const order = activity.orders.find(item => item.id === alert.target);
    go('orders', { id: alert.target, orderTab: isReceivedOrder(order) ? 'received' : 'mine' });
  }
}

function showNotificationToast(alerts) {
  const latest = alerts.at(-1);
  const popup = get('alerts');
  const row = node('div', undefined, 'row');
  const open = alerts.length === 1 ? () => openNotification(latest) : () => go('notifications');
  const label = alerts.length === 1 ? latest.text : alerts.length + ' new notifications';
  row.append(button(label, () => {
    popup.replaceChildren();
    return open();
  }), button('Dismiss', () => popup.replaceChildren()));
  popup.replaceChildren(row);
  clearTimeout(alertTimer);
  alertTimer = setTimeout(() => popup.replaceChildren(), 7000);
}

function reportActivityError(error) { notice(error.message); }

function activityApi(action, body) {
  const prefix = activeUser()?.startsWith('cloud-user-') ? 'cloud-auth/activity/' : 'activity/';
  return api(prefix + action, body);
}

async function refreshActivity() {
  if (!activeUser()) return;
  if (activityRequest) {
    await activityRequest;
    if (!activeUser()) return;
  }
  const account = activeUser();
  const request = activityApi('state');
  activityRequest = request;
  try {
    const next = await request;
    if (activeUser() !== account || JSON.stringify(activity) === JSON.stringify(next)) return;
    const draft = get('page').querySelector('input[name="message"]');
    const text = draft?.value;
    const focused = draft && document.activeElement === draft;
    const ordersChanged = JSON.stringify(activity.orders) !== JSON.stringify(next.orders);
    const newAlerts = next.alerts.filter(alert => !activity.alerts.some(previous => previous.id === alert.id));
    activity = next;
    if (newAlerts.length) showNotificationToast(newAlerts);
    if (view.name === 'notifications' && newAlerts.length && account.startsWith('cloud-user-')) {
      loadNotifications().catch(reportActivityError);
    }
    if (ordersChanged && account.startsWith('cloud-user-')) {
      api('cloud-listings').then(items => {
        if (activeUser() !== account) return;
        cloudListings = items;
        if (view.name === 'browse') browse();
        if (view.name === 'product') render();
      }).catch(reportActivityError);
    }
    if (view.name === 'admin' || view.name === 'post' || (view.name === 'profile' && (!registration || view.editProfile))) {
      renderAlerts();
      return;
    }
    render();
    const input = get('page').querySelector('input[name="message"]');
    if (input && text) input.value = text;
    if (input && focused) input.focus();
  } finally {
    if (activityRequest === request) activityRequest = null;
  }
}

let paymentCheckRunning = false;
async function checkReturnedPayments() {
  const account = activeUser();
  if (paymentCheckRunning || !account || view.name !== 'orders' || document.visibilityState !== 'visible') return;
  const pending = activity.orders.filter(item => 'cloud-user-' + item.buyer === account
    && item.status === 'pending' && item.paymentStarted && item.paymentMethod !== 'cod');
  const refunds = activity.orders.filter(item => item.refundStatus === 'pending'
    && [item.buyer, item.seller].some(id => 'cloud-user-' + id === account));
  if (!pending.length && !refunds.length) return;
  paymentCheckRunning = true;
  try {
    let updated = false;
    for (const item of pending) {
      if (activeUser() !== account || view.name !== 'orders' || document.visibilityState !== 'visible') break;
      const result = await api('cloud-auth/payment/check', { id: item.id }).catch(() => null);
      if (result?.paid) updated = true;
    }
    for (const item of refunds) {
      if (activeUser() !== account || view.name !== 'orders' || document.visibilityState !== 'visible') break;
      const result = await api('cloud-auth/refund/check', { id: item.id }).catch(() => null);
      if (result && ['processed', 'failed'].includes(result.status)) updated = true;
    }
    if (updated && activeUser() === account) await refreshActivity();
  } finally {
    paymentCheckRunning = false;
  }
}

function syncReturnedPayments() {
  refreshActivity().then(checkReturnedPayments).catch(reportActivityError);
}

window.addEventListener('pageshow', syncReturnedPayments);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && view.name === 'orders') syncReturnedPayments();
});
setInterval(() => { checkReturnedPayments().catch(reportActivityError); }, 10000);

setInterval(() => { refreshActivity().catch(reportActivityError); }, 3000);


run(async () => {
  cloudListings = await api('cloud-listings');
  if (view.name === 'browse') browse();
});
