import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const ALLOWED_PEOPLE = new Set(['Elsa', 'Nils', 'Alla']);

function normalizeIsoDate(value, fallbackIso) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
    return value.trim();
  }
  return fallbackIso;
}

function normalizeTime(value) {
  if (typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value.trim())) {
    return value.trim();
  }
  return null;
}

async function extractItemsWithLLM({ text, school, referenceDate }) {
  const prompt = [
    'Du extraherar skolhändelser och läxor/prov från ett svenskt veckobrev.',
    `Referensdatum (idag): ${referenceDate}`,
    `Skola: ${school || 'Okänd'}`,
    'Returnera ENDAST giltig JSON med formatet:',
    '{"events":[{"person":"Elsa|Nils|Alla","title":"...","event_date":"YYYY-MM-DD","start_time":"HH:MM|null"}],"homeworks":[{"person":"Elsa|Nils","title":"...","hw_type":"weekly|exam","due_date":"YYYY-MM-DD","target_count":1}]}',
    'Regler: använd bara fakta som står i brevet. Hitta inte på tider. Om datum saknar år, använd närmaste rimliga datum kring referensdatumet.',
    'Veckobrev:',
    text
  ].join('\n');

  const res = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'gpt-4.1-mini',
      input: prompt,
      text: { format: { type: 'json_object' } }
    })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`LLM-fel (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const rawOutput =
    data.output_text ||
    data.output?.[0]?.content?.[0]?.text ||
    '{}';

  return JSON.parse(rawOutput);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { text, school, referenceDate, pin } = req.body || {};

  if (process.env.INGEST_PIN && pin !== process.env.INGEST_PIN) {
    return res.status(401).json({ error: 'Ogiltig PIN-kod' });
  }

  if (!text || typeof text !== 'string' || text.trim().length < 10) {
    return res.status(400).json({ error: 'Klistra in ett veckobrev med text.' });
  }

  const fallbackIso = normalizeIsoDate(referenceDate, new Date().toISOString().slice(0, 10));
  const defaultPerson = school === 'lyckeby' ? 'Elsa' : (school === 'haga' ? 'Nils' : 'Alla');

  try {
    const parsed = await extractItemsWithLLM({
      text: text.trim().slice(0, 12000),
      school,
      referenceDate: fallbackIso
    });

    const eventsToInsert = (Array.isArray(parsed.events) ? parsed.events : [])
      .filter(ev => ev && ev.title)
      .map(ev => {
        const person = ALLOWED_PEOPLE.has(ev.person) ? ev.person : defaultPerson;
        const cleanTitle = String(ev.title).trim().replace(/^📩\s*/, '');
        return {
          event_date: normalizeIsoDate(ev.event_date, fallbackIso),
          start_time: normalizeTime(ev.start_time),
          person,
          title: `📩 ${cleanTitle}`,
          status: 'pending',
          is_dinner: false,
          recurrence: 'none'
        };
      });

    const homeworksToInsert = (Array.isArray(parsed.homeworks) ? parsed.homeworks : [])
      .filter(hw => hw && hw.title)
      .map(hw => {
        const person = hw.person === 'Nils' ? 'Nils' : (hw.person === 'Elsa' ? 'Elsa' : (defaultPerson === 'Nils' ? 'Nils' : 'Elsa'));
        const hwType = hw.hw_type === 'exam' ? 'exam' : 'weekly';
        const targetCount = Math.min(5, Math.max(1, Number(hw.target_count) || 1));
        return {
          person,
          title: String(hw.title).trim(),
          hw_type: hwType,
          due_date: normalizeIsoDate(hw.due_date, fallbackIso),
          target_count: targetCount,
          completed_count: 0,
          done: false,
          recurrence: hwType === 'weekly' ? 'weekly' : 'none'
        };
      });

    // Enkel deduplicering mot befintliga poster på samma datum och titel
    const existingDates = [...new Set([
      ...eventsToInsert.map(e => e.event_date),
      ...homeworksToInsert.map(h => h.due_date)
    ])];

    let existingEvents = [];
    let existingHomeworks = [];
    if (existingDates.length > 0) {
      const [evExisting, hwExisting] = await Promise.all([
        supabase.from('events').select('event_date,title').in('event_date', existingDates),
        supabase.from('homeworks').select('due_date,title').in('due_date', existingDates)
      ]);
      existingEvents = evExisting.data || [];
      existingHomeworks = hwExisting.data || [];
    }

    const dedupedEvents = eventsToInsert.filter(
      ev => !existingEvents.some(ex => ex.event_date === ev.event_date && ex.title.toLowerCase() === ev.title.toLowerCase())
    );
    const dedupedHomeworks = homeworksToInsert.filter(
      hw => !existingHomeworks.some(ex => ex.due_date === hw.due_date && ex.title.toLowerCase() === hw.title.toLowerCase())
    );

    let insertedEvents = [];
    let insertedHomeworks = [];

    if (dedupedEvents.length > 0) {
      const { data, error } = await supabase.from('events').insert(dedupedEvents).select();
      if (error) throw error;
      insertedEvents = data || [];
    }

    if (dedupedHomeworks.length > 0) {
      const { data, error } = await supabase.from('homeworks').insert(dedupedHomeworks).select();
      if (error) throw error;
      insertedHomeworks = data || [];
    }

    return res.status(200).json({
      ok: true,
      insertedEventsCount: insertedEvents.length,
      insertedHomeworksCount: insertedHomeworks.length,
      skippedDuplicates: (eventsToInsert.length - dedupedEvents.length) + (homeworksToInsert.length - dedupedHomeworks.length),
      events: insertedEvents,
      homeworks: insertedHomeworks
    });
  } catch (err) {
    console.error('ingest-letter error:', err);
    return res.status(500).json({ error: err.message || 'Kunde inte tolka veckobrevet.' });
  }
}
