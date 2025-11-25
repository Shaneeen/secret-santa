const http = require('http');
const fs = require('fs');
const path = require('path');
const { randomBytes } = require('crypto');

const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'rooms.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = process.env.PORT || 3000;

function ensureDataStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify({ rooms: {} }, null, 2));
  }
}

function loadData() {
  ensureDataStore();
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error('Failed to read data file, resetting store', err);
    return { rooms: {} };
  }
}

function saveData(data) {
  ensureDataStore();
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(payload));
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e6) {
        reject(new Error('Payload too large'));
        req.connection.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (err) {
        reject(new Error('Invalid JSON'));
      }
    });
  });
}

function randomCode(length = 6) {
  return randomBytes(length).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, length).toUpperCase();
}

function generateToken() {
  return randomBytes(24).toString('hex');
}

function shuffleAssignments(participants) {
  const ids = participants.map((p) => p.id);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const shuffled = [...ids].sort(() => Math.random() - 0.5);
    const valid = shuffled.every((id, idx) => id !== ids[idx]);
    if (valid) return shuffled;
  }
  // fallback: rotate list by one to guarantee no self-match
  return ids.slice(1).concat(ids[0]);
}

async function sendMailgunEmail({ to, subject, text }) {
  const apiKey = process.env.MAILGUN_API_KEY;
  const domain = process.env.MAILGUN_DOMAIN;
  const from = process.env.MAILGUN_FROM || 'Secret Santa <santa@example.com>';

  if (!apiKey || !domain) {
    console.warn('Mailgun not configured; skipping send for', to);
    return { skipped: true };
  }

  const auth = Buffer.from(`api:${apiKey}`).toString('base64');
  const body = new URLSearchParams({
    from,
    to,
    subject,
    text,
  });

  const response = await fetch(`https://api.mailgun.net/v3/${domain}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Mailgun error: ${response.status} - ${errorText}`);
  }

  return response.json();
}

function summarizeRoom(room, includeSensitive) {
  const base = {
    code: room.code,
    finalized: room.finalized,
    createdAt: room.createdAt,
    participantCount: room.participants.length,
  };
  const safeParticipants = room.participants.map((p) => ({
    name: p.name,
    vibePercent: p.vibePercent,
  }));
  if (includeSensitive) {
    return {
      ...base,
      participants: safeParticipants,
      assignments: room.assignments || [],
    };
  }
  return {
    ...base,
    participants: safeParticipants,
  };
}

function serveStatic(req, res) {
  let reqPath = new URL(req.url, `http://${req.headers.host}`).pathname;
  if (reqPath === '/') reqPath = '/index.html';
  const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType =
      ext === '.html'
        ? 'text/html'
        : ext === '.css'
        ? 'text/css'
        : ext === '.js'
        ? 'application/javascript'
        : ext === '.svg'
        ? 'image/svg+xml'
        : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(content);
  });
}

async function handleRequest(req, res) {
  const { pathname, searchParams } = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === 'OPTIONS') {
    sendJson(res, 200, {});
    return;
  }

  if (pathname.startsWith('/api/rooms')) {
    const data = loadData();
    const parts = pathname.split('/').filter(Boolean); // [api, rooms, :code, participants?]

    if (req.method === 'POST' && pathname === '/api/rooms') {
      try {
        const body = await parseBody(req);
        const code = randomCode(6);
        const hostToken = generateToken();
        const now = new Date().toISOString();
        data.rooms[code] = {
          code,
          hostToken,
          createdAt: now,
          finalized: false,
          participants: [],
          assignments: [],
          details: {
            hostName: body.hostName || 'Host',
            budget: body.budget || '',
          },
        };
        saveData(data);
        sendJson(res, 201, { code, hostToken });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    const roomCode = parts[2];
    const room = data.rooms[roomCode];
    if (!room) {
      sendJson(res, 404, { error: 'Room not found' });
      return;
    }

    if (req.method === 'GET' && parts.length === 3) {
      const hostToken = searchParams.get('hostToken');
      const includeSensitive = hostToken && hostToken === room.hostToken;
      sendJson(res, 200, summarizeRoom(room, includeSensitive));
      return;
    }

    if (req.method === 'POST' && parts[3] === 'participants') {
      try {
        const body = await parseBody(req);
        if (!body.name || !body.email) {
          sendJson(res, 400, { error: 'Name and email are required' });
          return;
        }
        const participant = {
          id: randomBytes(8).toString('hex'),
          name: body.name.trim(),
          email: body.email.trim(),
          wishlist: (body.wishlist || '').trim(),
          vibePercent: Number(body.vibePercent || 50),
          joinedAt: new Date().toISOString(),
        };
        room.participants.push(participant);
        saveData(data);
        sendJson(res, 201, { participantCount: room.participants.length });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    if (req.method === 'POST' && parts[3] === 'finalize') {
      try {
        const body = await parseBody(req);
        if (body.hostToken !== room.hostToken) {
          sendJson(res, 403, { error: 'Invalid host token' });
          return;
        }
        if (room.participants.length < 2) {
          sendJson(res, 400, { error: 'Need at least 2 participants to finalize' });
          return;
        }

        const shuffled = shuffleAssignments(room.participants);
        room.assignments = room.participants.map((giver, idx) => ({
          giverId: giver.id,
          receiverId: shuffled[idx],
        }));
        room.finalized = true;
        room.assignedAt = new Date().toISOString();
        saveData(data);

        const sendPromises = room.assignments.map(async ({ giverId, receiverId }) => {
          const giver = room.participants.find((p) => p.id === giverId);
          const receiver = room.participants.find((p) => p.id === receiverId);
          const budgetLine = room.details.budget ? `Budget: ${room.details.budget}\n` : '';
          const text = `Ho ho ho, ${giver.name}!\n\nYou're the Secret Santa for ${receiver.name}.\n${budgetLine}Wishlist: ${receiver.wishlist || 'No wishlist provided.'}\nGift vibe: ${receiver.vibePercent}% playful (0 = classic, 100 = chaotic)\n\nPlease keep it secret!\n`;
          try {
            await sendMailgunEmail({
              to: `${giver.name} <${giver.email}>`,
              subject: 'Your Secret Santa assignment',
              text,
            });
          } catch (err) {
            console.error('Failed to send email to', giver.email, err.message);
          }
        });

        Promise.all(sendPromises).catch((err) => console.error('Email send error', err));
        sendJson(res, 200, { assignments: room.assignments.length, finalized: true });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    sendJson(res, 404, { error: 'Endpoint not found' });
    return;
  }

  return serveStatic(req, res);
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('Unexpected error', err);
    sendJson(res, 500, { error: 'Internal server error' });
  });
});

server.listen(PORT, () => {
  console.log(`Secret Santa server running at http://localhost:${PORT}`);
});
