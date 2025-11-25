const qs = (selector) => document.querySelector(selector);

const createRoomForm = qs('#createRoomForm');
const joinRoomForm = qs('#joinRoomForm');
const loadRoomForm = qs('#loadRoomForm');
const finalizeBtn = qs('#finalizeBtn');
const hostResult = qs('#hostResult');
const roomCodeDisplay = qs('#roomCodeDisplay');
const hostTokenDisplay = qs('#hostTokenDisplay');
const joinStatus = qs('#joinStatus');
const consoleStatus = qs('#consoleStatus');
const participantList = qs('#participantList');
const vibeSlider = joinRoomForm.querySelector('input[name="vibePercent"]');
const vibeValue = qs('#vibeValue');

function toast(el, message, ok = true) {
  el.textContent = message;
  el.style.color = ok ? '#7dd3fc' : '#ff9bb7';
}

function saveHostInfo(code, token) {
  localStorage.setItem('santaHostCode', code);
  localStorage.setItem('santaHostToken', token);
}

function loadHostInfo() {
  return {
    code: localStorage.getItem('santaHostCode') || '',
    token: localStorage.getItem('santaHostToken') || '',
  };
}

async function createRoom(payload) {
  const res = await fetch('/api/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error('Could not create room');
  return res.json();
}

async function joinRoom(code, payload) {
  const res = await fetch(`/api/rooms/${code}/participants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || 'Unable to join room');
  }
  return res.json();
}

async function fetchRoom(code, token) {
  const res = await fetch(`/api/rooms/${code}?hostToken=${encodeURIComponent(token || '')}`);
  if (!res.ok) throw new Error('Room not found');
  return res.json();
}

async function finalizeRoom(code, token) {
  const res = await fetch(`/api/rooms/${code}/finalize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostToken: token }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || 'Unable to finalize');
  }
  return res.json();
}

function renderParticipants(room) {
  participantList.innerHTML = '';
  if (!room.participants || !room.participants.length) {
    participantList.innerHTML = '<p class="hint">No participants yet.</p>';
    return;
  }

  room.participants.forEach((p) => {
    const item = document.createElement('div');
    item.className = 'list-item';
    item.innerHTML = `
      <div class="label">Vibe ${p.vibePercent ?? 50}%</div>
      <div class="pill">${p.name}</div>
    `;
    participantList.appendChild(item);
  });
}

function updateHero(room) {
  if (!room) return;
  qs('#heroRoomCode').textContent = room.code || '—';
  qs('#heroCount').textContent = room.participantCount ?? room.participants?.length ?? 0;
  qs('#heroFinalized').textContent = room.finalized ? 'Yes' : 'No';
}

createRoomForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const formData = new FormData(createRoomForm);
  const payload = Object.fromEntries(formData.entries());
  try {
    const { code, hostToken } = await createRoom(payload);
    roomCodeDisplay.textContent = code;
    hostTokenDisplay.textContent = hostToken;
    hostResult.classList.remove('hidden');
    saveHostInfo(code, hostToken);
    const hostForm = new FormData(loadRoomForm);
    hostForm.set('roomCode', code);
    hostForm.set('hostToken', hostToken);
    loadRoomForm.roomCode.value = code;
    loadRoomForm.hostToken.value = hostToken;
    toast(consoleStatus, 'Room created. Load the console to monitor.');
    updateHero({ code, participantCount: 0, finalized: false });
  } catch (err) {
    toast(consoleStatus, err.message, false);
  }
});

joinRoomForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const formData = new FormData(joinRoomForm);
  const payload = Object.fromEntries(formData.entries());
  const code = (payload.roomCode || '').toUpperCase().trim();
  payload.roomCode = code;
  payload.vibePercent = Number(payload.vibePercent || 50);
  try {
    await joinRoom(code, payload);
    toast(joinStatus, 'Saved! Watch your inbox after the host shuffles.');
    joinRoomForm.reset();
    vibeSlider.value = 50;
    vibeValue.textContent = '50%';
  } catch (err) {
    toast(joinStatus, err.message, false);
  }
});

loadRoomForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const formData = new FormData(loadRoomForm);
  const code = (formData.get('roomCode') || '').toUpperCase();
  const token = formData.get('hostToken') || '';
  try {
    const room = await fetchRoom(code, token);
    renderParticipants(room);
    updateHero(room);
    saveHostInfo(code, token);
    const count = room.participantCount ?? room.participants?.length ?? 0;
    toast(consoleStatus, `${count} participant${count === 1 ? '' : 's'} loaded.`);
  } catch (err) {
    toast(consoleStatus, err.message, false);
  }
});

finalizeBtn.addEventListener('click', async () => {
  const code = loadRoomForm.roomCode.value.trim().toUpperCase();
  const token = loadRoomForm.hostToken.value.trim();
  if (!code || !token) {
    toast(consoleStatus, 'Add room code and host token first.', false);
    return;
  }
  finalizeBtn.disabled = true;
  finalizeBtn.textContent = 'Shuffling...';
  try {
    await finalizeRoom(code, token);
    const room = await fetchRoom(code, token);
    renderParticipants(room);
    updateHero(room);
    toast(consoleStatus, 'Pairs sent! Check Mailgun logs for delivery.');
  } catch (err) {
    toast(consoleStatus, err.message, false);
  } finally {
    finalizeBtn.disabled = false;
    finalizeBtn.textContent = 'Shuffle + send emails';
  }
});

vibeSlider.addEventListener('input', (e) => {
  vibeValue.textContent = `${e.target.value}%`;
});

const heroScrollButtons = () => {
  qs('#scrollToHost').addEventListener('click', () => {
    document.getElementById('hostCard').scrollIntoView({ behavior: 'smooth' });
  });
  qs('#scrollToJoin').addEventListener('click', () => {
    document.getElementById('joinCard').scrollIntoView({ behavior: 'smooth' });
  });
};

qs('#copyHostInfo').addEventListener('click', async () => {
  const text = `Room: ${roomCodeDisplay.textContent}\nHost token: ${hostTokenDisplay.textContent}`;
  try {
    await navigator.clipboard.writeText(text);
    toast(consoleStatus, 'Copied to clipboard');
  } catch (err) {
    toast(consoleStatus, 'Could not copy', false);
  }
});

function restoreHostInputs() {
  const { code, token } = loadHostInfo();
  if (code) loadRoomForm.roomCode.value = code;
  if (token) loadRoomForm.hostToken.value = token;
}

heroScrollButtons();
restoreHostInputs();
