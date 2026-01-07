require('dotenv').config();
const http = require('http');
const path = require('path');
const { randomBytes } = require('crypto');
const fs = require('fs');
const { createClient } = require('@supabase/supabase-js');

const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = process.env.PORT || 3000;

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://gpdfyuvmvnzhojubgrsc.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_KEY ;
const supabase = SUPABASE_KEY ? createClient(SUPABASE_URL, SUPABASE_KEY) : null;
console.log('SUPABASE_URL =', SUPABASE_URL);
console.log('SUPABASE_KEY present?', !!SUPABASE_KEY);

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(payload));
}

function ensureSupabaseConfigured(res) {
  if (SUPABASE_KEY) return true;
  sendJson(res, 500, { error: 'Server is missing SUPABASE_KEY environment variable' });
  return false;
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

function normalizeRoom(rawRoom, participants = [], assignments = []) {
  if (!rawRoom) return null;
  return {
    code: rawRoom.code,
    hostToken: rawRoom.host_token,
    createdAt: rawRoom.created_at,
    finalized: rawRoom.finalized,
    assignedAt: rawRoom.assigned_at,
    details: rawRoom.details || {},
    participants: participants.map((p) => ({
      id: p.id,
      name: p.name,
      email: p.email,
      wishlist: p.wishlist || '',
      vibePercent: Number(p.vibe_percent || 0),
      joinedAt: p.joined_at,
    })),
    assignments: assignments.map((a) => ({
      id: a.id,
      giverId: a.giver_id,
      receiverId: a.receiver_id,
    })),
  };
}

async function fetchRoomWithDetails(roomCode) {
  const { data: room, error } = await supabase.from('rooms').select('*').eq('code', roomCode).maybeSingle();
  if (error) throw new Error(`Supabase rooms fetch failed: ${error.message}`);
  if (!room) return null;

  const { data: participants, error: participantsError } = await supabase
    .from('participants')
    .select('*')
    .eq('room_code', roomCode)
    .order('joined_at', { ascending: true });
  if (participantsError) throw new Error(`Supabase participants fetch failed: ${participantsError.message}`);

  const { data: assignments, error: assignmentsError } = await supabase
    .from('assignments')
    .select('*')
    .eq('room_code', roomCode);
  if (assignmentsError) throw new Error(`Supabase assignments fetch failed: ${assignmentsError.message}`);

  return normalizeRoom(room, participants || [], assignments || []);
}

async function createRoomRecord({ hostName, budget }) {
  const code = randomCode(6);
  const hostToken = generateToken();
  const now = new Date().toISOString();
  const details = { hostName: hostName || 'Host', budget: budget || '' };

  const { error } = await supabase.from('rooms').insert({
    code,
    host_token: hostToken,
    created_at: now,
    finalized: false,
    assigned_at: null,
    details,
  });
  if (error) throw new Error(`Supabase room insert failed: ${error.message}`);

  return { code, hostToken };
}

async function addParticipantToRoom(roomCode, participant) {
  const { error } = await supabase.from('participants').insert({
    id: participant.id,
    room_code: roomCode,
    name: participant.name,
    email: participant.email,
    wishlist: participant.wishlist,
    vibe_percent: participant.vibePercent,
    joined_at: participant.joinedAt,
  });
  if (error) throw new Error(`Supabase participant insert failed: ${error.message}`);
}

async function saveAssignments(roomCode, assignments) {
  // clear old assignments and save new ones
  const deleteResult = await supabase.from('assignments').delete().eq('room_code', roomCode);
  if (deleteResult.error) throw new Error(`Supabase assignment cleanup failed: ${deleteResult.error.message}`);

  const rows = assignments.map((assignment) => ({
    id: randomBytes(8).toString('hex'),
    room_code: roomCode,
    giver_id: assignment.giverId,
    receiver_id: assignment.receiverId,
  }));
  const insertResult = await supabase.from('assignments').insert(rows);
  if (insertResult.error) throw new Error(`Supabase assignment insert failed: ${insertResult.error.message}`);
}

async function markRoomFinalized(roomCode) {
  const { error } = await supabase
    .from('rooms')
    .update({ finalized: true, assigned_at: new Date().toISOString() })
    .eq('code', roomCode);
  if (error) throw new Error(`Supabase room finalize failed: ${error.message}`);
}

async function sendMailgunEmail({ to, subject, text }) {
  const apiKey = process.env.MAILGUN_API_KEY;
  const domain = process.env.MAILGUN_DOMAIN;
  const from = process.env.MAILGUN_FROM || 'Secret Santa <santa@example.com>';
  const region = process.env.MAILGUN_REGION; // e.g. "eu"
  const apiBase = process.env.MAILGUN_API_BASE || (region === 'eu' ? 'https://api.eu.mailgun.net' : 'https://api.mailgun.net');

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

  const response = await fetch(`${apiBase}/v3/${domain}/messages`, {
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
    if (!ensureSupabaseConfigured(res)) return;
    const parts = pathname.split('/').filter(Boolean); // [api, rooms, :code, participants?]

    if (req.method === 'POST' && pathname === '/api/rooms') {
      try {
        const body = await parseBody(req);
        const { code, hostToken } = await createRoomRecord(body);
        sendJson(res, 201, { code, hostToken });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    const roomCode = parts[2];
    let room;
    try {
      room = await fetchRoomWithDetails(roomCode);
    } catch (err) {
      console.error(err.message);
      sendJson(res, 500, { error: 'Database error' });
      return;
    }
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
        await addParticipantToRoom(roomCode, participant);
        sendJson(res, 201, { participantCount: room.participants.length + 1 });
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
        const assignments = room.participants.map((giver, idx) => ({
          giverId: giver.id,
          receiverId: shuffled[idx],
        }));

        await saveAssignments(roomCode, assignments);
        await markRoomFinalized(roomCode);

        const sendPromises = assignments.map(async ({ giverId, receiverId }) => {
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
        sendJson(res, 200, { assignments: assignments.length, finalized: true });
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
