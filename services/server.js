import express from 'express';
import axios from 'axios';
import cors from 'cors';
import dotenv from 'dotenv';
import * as cheerio from 'cheerio';

dotenv.config();

const PORT = process.env.PORT || 3000;
const OPENWEATHER_API_KEY = process.env.OPENWEATHER_API_KEY;

// Every upstream call gets a timeout so a slow provider can't hang a request forever.
const http = axios.create({ timeout: 10000 });

const app = express();
app.use(cors());

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Small in-memory TTL cache. Disaster counts, jobs and weather don't change by
// the second, so caching them saves upstream quota and speeds up repeat visits.
const cache = new Map();
const cached = async (key, ttlMs, producer) => {
    const hit = cache.get(key);
    if (hit && hit.expires > Date.now()) {
        return hit.value;
    }
    const value = await producer();
    cache.set(key, { value, expires: Date.now() + ttlMs });
    return value;
};
const TEN_MINUTES = 10 * 60 * 1000;

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const describeUpstreamError = (error) => {
    if (error.response) {
        const data = error.response.data;
        const detail = typeof data === 'object' && data !== null
            ? data.message || data.error || data.reason || JSON.stringify(data)
            : data;
        return `HTTP ${error.response.status}${detail ? `: ${detail}` : ''}`;
    }
    if (error.code === 'ECONNABORTED') {
        return 'timed out';
    }
    return error.message;
};

// Express 4 doesn't catch rejected promises, so every async route goes through
// this wrapper. It guarantees the client always gets a JSON response.
const route = (handler) => async (req, res) => {
    try {
        await handler(req, res);
    } catch (error) {
        const status = error instanceof HttpError ? error.status : 502;
        console.error(`${req.method} ${req.originalUrl} failed:`, error.message);
        res.status(status).json({ error: error.message });
    }
};

const parseCoords = (query) => {
    const lat = Number(query.lat);
    const long = Number(query.long);
    if (query.lat === undefined || query.long === undefined || Number.isNaN(lat) || Number.isNaN(long)) {
        throw new HttpError(400, 'Latitude and Longitude are required.');
    }
    if (Math.abs(lat) > 90 || Math.abs(long) > 180) {
        throw new HttpError(400, 'Latitude or Longitude is out of range.');
    }
    return { lat, long };
};

// Try each provider in order and return the first success. If all of them fail,
// the error lists why each one failed, which makes outages easy to diagnose.
const firstSuccessful = async (label, providers) => {
    const failures = [];
    for (const [name, provider] of providers) {
        try {
            return await provider();
        } catch (error) {
            failures.push(`${name}: ${describeUpstreamError(error)}`);
            console.warn(`${label} via ${name} failed:`, describeUpstreamError(error));
        }
    }
    throw new HttpError(502, `Could not fetch ${label}. ${failures.join('; ')}`);
};

// ---------------------------------------------------------------------------
// Weather providers
//
// OpenWeather is the primary source. Open-Meteo is a free, keyless fallback, so
// the predictors keep working if the OpenWeather key is missing, revoked or
// over quota. Responses are normalised to the shapes the frontend has always
// received, so older frontend builds keep working too.
// ---------------------------------------------------------------------------

const openWeatherGeocode = async (locationName) => {
    if (!OPENWEATHER_API_KEY) throw new Error('OPENWEATHER_API_KEY is not set');
    const { data } = await http.get('https://api.openweathermap.org/geo/1.0/direct', {
        params: { q: `${locationName},IN`, limit: 5, appid: OPENWEATHER_API_KEY },
    });
    if (!Array.isArray(data)) throw new Error('unexpected response');
    return data.map(place => ({
        name: place.name,
        state: place.state,
        country: place.country,
        lat: place.lat,
        lon: place.lon,
        source: 'openweather',
    }));
};

const openMeteoGeocode = async (locationName) => {
    const { data } = await http.get('https://geocoding-api.open-meteo.com/v1/search', {
        params: { name: locationName, count: 5, language: 'en', format: 'json', countryCode: 'IN' },
    });
    // Open-Meteo omits "results" entirely when nothing matches.
    const results = Array.isArray(data.results) ? data.results : [];
    return results.map(place => ({
        name: place.name,
        state: place.admin1,
        country: place.country_code,
        lat: place.latitude,
        lon: place.longitude,
        source: 'open-meteo',
    }));
};

const openWeatherCurrent = async (lat, long) => {
    if (!OPENWEATHER_API_KEY) throw new Error('OPENWEATHER_API_KEY is not set');
    const { data } = await http.get('https://api.openweathermap.org/data/2.5/weather', {
        params: { lat, lon: long, units: 'metric', appid: OPENWEATHER_API_KEY },
    });
    return {
        main: { temp: data.main.temp, temp_max: data.main.temp_max },
        wind: { speed: data.wind.speed }, // metres per second
        source: 'openweather',
    };
};

const openMeteoCurrent = async (lat, long) => {
    const { data } = await http.get('https://api.open-meteo.com/v1/forecast', {
        params: {
            latitude: lat,
            longitude: long,
            current: 'temperature_2m,wind_speed_10m',
            daily: 'temperature_2m_max',
            wind_speed_unit: 'ms',
            timezone: 'auto',
            forecast_days: 1,
        },
    });
    return {
        main: { temp: data.current.temperature_2m, temp_max: data.daily.temperature_2m_max[0] },
        wind: { speed: data.current.wind_speed_10m }, // metres per second
        source: 'open-meteo',
    };
};

const openTopoElevation = async (lat, long) => {
    const { data } = await http.get('https://api.opentopodata.org/v1/srtm90m', {
        params: { locations: `${lat},${long}` },
    });
    const elevation = data?.results?.[0]?.elevation;
    if (typeof elevation !== 'number') throw new Error('no elevation in response');
    return { results: [{ elevation }], source: 'opentopodata' };
};

const openMeteoElevation = async (lat, long) => {
    const { data } = await http.get('https://api.open-meteo.com/v1/elevation', {
        params: { latitude: lat, longitude: long },
    });
    const elevation = data?.elevation?.[0];
    if (typeof elevation !== 'number') throw new Error('no elevation in response');
    return { results: [{ elevation }], source: 'open-meteo' };
};

// ---------------------------------------------------------------------------
// Disasters: GDACS, the Global Disaster Alert and Coordination System run by
// the UN and the European Commission. Free and keyless. (ReliefWeb's API now
// only serves pre-approved appnames, which take days to get.)
// ---------------------------------------------------------------------------

const GDACS_SEARCH_URL = 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH';
// Earthquake, tropical cyclone, flood, volcano, drought, wildfire.
const GDACS_EVENT_TYPES = 'EQ;TC;FL;VO;DR;WF';
const GDACS_EVENT_TYPE_NAMES = {
    EQ: 'Earthquake', TC: 'Tropical Cyclone', FL: 'Flood', VO: 'Volcano', DR: 'Drought', WF: 'Wildfire',
};
const GDACS_PAGE_SIZE = 100;
const GDACS_MAX_PAGES = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
// GDACS sometimes leaves "iscurrent" set long after an event ends, so an event
// only counts as active if it was also updated within this window.
const ACTIVE_WINDOW_DAYS = 14;

const isoDate = (date) => date.toISOString().slice(0, 10);

const affectsIndia = (properties) =>
    properties.iso3 === 'IND'
    || (Array.isArray(properties.affectedcountries)
        && properties.affectedcountries.some(country => country.iso3 === 'IND'))
    || /\bIndia\b/.test(properties.country || '');

// Returns one record per GDACS event affecting India between the two dates.
// GDACS lists every update ("episode") of an event separately, so episodes are
// merged and the most recent one is kept.
const fetchGdacsIndiaEvents = async (fromDate, toDate) => {
    const events = new Map();
    for (let page = 1; page <= GDACS_MAX_PAGES; page++) {
        const response = await http.get(GDACS_SEARCH_URL, {
            params: {
                eventlist: GDACS_EVENT_TYPES,
                country: 'India',
                fromdate: isoDate(fromDate),
                todate: isoDate(toDate),
                // Without this GDACS silently leaves out green (low-impact) alerts.
                alertlevel: 'green;orange;red',
                pagesize: GDACS_PAGE_SIZE,
                pagenumber: page,
            },
        });
        // GDACS answers "204 No Content" when nothing matches.
        const features = Array.isArray(response.data?.features) ? response.data.features : [];
        for (const feature of features) {
            const properties = feature.properties || {};
            if (!affectsIndia(properties)) continue;
            const key = `${properties.eventtype}-${properties.eventid}`;
            const existing = events.get(key);
            if (!existing || new Date(properties.todate) > new Date(existing.todate)) {
                events.set(key, properties);
            }
        }
        if (features.length < GDACS_PAGE_SIZE) break;
    }
    return [...events.values()];
};

const isActive = (event, now) =>
    String(event.iscurrent) === 'true' && new Date(event.todate).getTime() >= now - ACTIVE_WINDOW_DAYS * DAY_MS;

// ---------------------------------------------------------------------------
// Jobs: the official United Nations Careers RSS feed (careers.un.org/jobfeed).
// Free and keyless. Each item's description holds "Label : value" lines such
// as "Duty Station : NEW DELHI" separated by <br> tags.
// ---------------------------------------------------------------------------

const UN_CAREERS_FEED_URL = 'https://careers.un.org/jobfeed';
const INDIAN_DUTY_STATIONS = /\b(INDIA|NEW DELHI|DELHI|MUMBAI|CHENNAI|KOLKATA|BENGALURU|BANGALORE|HYDERABAD|GUWAHATI|BHUBANESWAR|LUCKNOW|PATNA|JAIPUR|AHMEDABAD|PUNE|RAIPUR|BHOPAL|SRINAGAR)\b/i;
const HUMANITARIAN_WORK = /humanitarian|disaster|emergenc|refugee|relief|OCHA/i;
const MAX_JOBS = 25;

const toTitleCase = (text) => text.toLowerCase().replace(/\b\w/g, letter => letter.toUpperCase());

// "07/22/2026 23:59:59 PM (New York time)" -> "2026-07-22"
const parseUsDate = (text) => {
    const match = /(\d{2})\/(\d{2})\/(\d{4})/.exec(text || '');
    return match ? `${match[3]}-${match[1]}-${match[2]}` : null;
};

const parseUnCareersFeed = (xml) => {
    const $ = cheerio.load(xml, { xml: true });
    return $('item').toArray().map(item => {
        const $item = $(item);
        const fields = {};
        $item.find('description').text().split(/<br\s*\/?>/i).forEach(line => {
            const text = line.replace(/<[^>]+>/g, '').trim();
            const colon = text.indexOf(':');
            if (colon > 0) {
                fields[text.slice(0, colon).trim()] = text.slice(colon + 1).trim();
            }
        });
        const link = $item.find('link').text().trim() || $item.find('guid').text().trim();
        const dutyStation = fields['Duty Station'] || '';
        return {
            id: fields['Job ID'] || link,
            title: $item.find('title').text().trim(),
            source: fields['Department/Office'] || 'United Nations',
            location: dutyStation ? toTitleCase(dutyStation) : 'Not specified',
            closing: parseUsDate(fields.Deadline),
            url: link,
            inIndia: INDIAN_DUTY_STATIONS.test(dutyStation),
            humanitarian: HUMANITARIAN_WORK.test(`${fields['Job Network'] || ''} ${fields['Job Family'] || ''} ${fields['Department/Office'] || ''}`),
        };
    }).filter(job => job.title && job.url);
};

// India-based openings first, then UN humanitarian openings elsewhere.
const selectReliefJobs = (jobs, today = isoDate(new Date())) => {
    const open = jobs.filter(job => !job.closing || job.closing >= today);
    const india = open.filter(job => job.inIndia);
    const humanitarian = open.filter(job => !job.inIndia && job.humanitarian);
    return [...india, ...humanitarian].slice(0, MAX_JOBS);
};

// Some sites reject requests that announce themselves as a script, so the feed
// is requested the way a browser or feed reader would. One retry covers
// transient network failures.
const UN_CAREERS_REQUEST = {
    timeout: 30000,
    responseType: 'text',
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        Accept: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5',
        'Accept-Language': 'en-US,en;q=0.9',
    },
};

const fetchUnCareersJobs = async () => {
    let lastError;
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const { data } = await http.get(UN_CAREERS_FEED_URL, UN_CAREERS_REQUEST);
            const jobs = parseUnCareersFeed(data);
            if (jobs.length === 0) {
                throw new Error(`feed contained no job items (starts with: ${String(data).slice(0, 80).replace(/\s+/g, ' ')})`);
            }
            return jobs;
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError;
};

// The last successful job list, served if the feed is temporarily unreachable.
let lastGoodJobs = null;

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

app.get('/location', route(async (req, res) => {
    const locationName = (req.query.locationName || '').trim();
    if (!locationName) {
        throw new HttpError(400, 'Location name is required.');
    }
    const places = await cached(`location:${locationName.toLowerCase()}`, TEN_MINUTES * 6, async () => {
        const providers = [
            ['OpenWeather', () => openWeatherGeocode(locationName)],
            ['Open-Meteo', () => openMeteoGeocode(locationName)],
        ];
        const failures = [];
        let anyProviderAnswered = false;
        for (const [name, provider] of providers) {
            try {
                const results = await provider();
                anyProviderAnswered = true;
                if (results.length > 0) return results;
            } catch (error) {
                failures.push(`${name}: ${describeUpstreamError(error)}`);
                console.warn(`location via ${name} failed:`, describeUpstreamError(error));
            }
        }
        // A provider answering "no matches" means the place genuinely wasn't found,
        // which is a normal outcome (empty list), not a server error.
        if (anyProviderAnswered) return [];
        throw new HttpError(502, `Could not fetch location. ${failures.join('; ')}`);
    });
    res.json(places);
}));

app.get('/weather', route(async (req, res) => {
    const { lat, long } = parseCoords(req.query);
    const weather = await cached(`weather:${lat.toFixed(2)},${long.toFixed(2)}`, TEN_MINUTES, () =>
        firstSuccessful('weather', [
            ['OpenWeather', () => openWeatherCurrent(lat, long)],
            ['Open-Meteo', () => openMeteoCurrent(lat, long)],
        ]),
    );
    res.json(weather);
}));

app.get('/elevation', route(async (req, res) => {
    const { lat, long } = parseCoords(req.query);
    // Elevation never changes, so cache it for a day.
    const elevation = await cached(`elevation:${lat.toFixed(3)},${long.toFixed(3)}`, TEN_MINUTES * 144, () =>
        firstSuccessful('elevation', [
            ['OpenTopoData', () => openTopoElevation(lat, long)],
            ['Open-Meteo', () => openMeteoElevation(lat, long)],
        ]),
    );
    res.json(elevation);
}));

app.get('/disasters/summary', route(async (req, res) => {
    const summary = await cached('disasters:summary', TEN_MINUTES * 3, async () => {
        const now = Date.now();
        const windowStart = new Date(now - 365 * DAY_MS);
        let events;
        try {
            events = await fetchGdacsIndiaEvents(windowStart, new Date(now));
        } catch (error) {
            throw new HttpError(502, `GDACS request failed (${describeUpstreamError(error)})`);
        }
        const active = events
            .filter(event => isActive(event, now))
            .sort((a, b) => new Date(b.todate) - new Date(a.todate));
        return {
            total: events.length,
            ongoing: active.length,
            since: isoDate(windowStart),
            ongoingEvents: active.map(event => ({
                type: GDACS_EVENT_TYPE_NAMES[event.eventtype] || event.eventtype,
                name: event.name,
                alertLevel: event.alertlevel,
                url: event.url?.report,
            })),
            source: 'GDACS',
        };
    });
    res.json(summary);
}));

app.get('/jobs', route(async (req, res) => {
    const jobs = await cached('jobs', TEN_MINUTES * 3, async () => {
        let allJobs;
        try {
            allJobs = await fetchUnCareersJobs();
        } catch (error) {
            if (lastGoodJobs) {
                console.warn('UN Careers feed failed, serving the last good list:', describeUpstreamError(error));
                return lastGoodJobs;
            }
            throw new HttpError(502, `UN Careers feed request failed (${describeUpstreamError(error)})`);
        }
        lastGoodJobs = selectReliefJobs(allJobs).map(({ id, title, source, location, closing, url, inIndia }) => ({
            id, title, source, location, closing, url, inIndia,
        }));
        return lastGoodJobs;
    });
    res.json(jobs);
}));

// Diagnostics: open this URL in a browser to see which upstream services work.
app.get('/health', route(async (req, res) => {
    const check = async (fn) => {
        try {
            await fn();
            return 'ok';
        } catch (error) {
            return describeUpstreamError(error);
        }
    };
    const now = Date.now();
    const [openweather, openMeteo, gdacs, unCareers] = await Promise.all([
        check(() => openWeatherCurrent(28.61, 77.21)),
        check(() => openMeteoCurrent(28.61, 77.21)),
        check(() => fetchGdacsIndiaEvents(new Date(now - 30 * DAY_MS), new Date(now))),
        check(() => fetchUnCareersJobs()),
    ]);
    res.json({
        status: 'up',
        config: { openweatherKeySet: Boolean(OPENWEATHER_API_KEY) },
        upstreams: { openweather, openMeteo, gdacs, unCareers },
    });
}));

app.use((req, res) => {
    res.status(404).json({ error: `No route for ${req.method} ${req.path}` });
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
