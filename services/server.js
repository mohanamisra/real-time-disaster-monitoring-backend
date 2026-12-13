import express from 'express';
import axios from 'axios';
import cors from 'cors';
import dotenv from 'dotenv';

dotenv.config();

const PORT = process.env.PORT || 3000;
const OPENWEATHER_API_KEY = process.env.OPENWEATHER_API_KEY;
const RELIEFWEB_APPNAME = process.env.RELIEFWEB_APPNAME;

const RELIEFWEB_BASE_URL = 'https://api.reliefweb.int/v2';
const RELIEFWEB_INDIA_COUNTRY_ID = 119;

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
// ReliefWeb (API v2 — v1 was retired and now returns HTTP 410)
// ---------------------------------------------------------------------------

const reliefWebGet = async (endpoint, { query, limit = 10, profile = 'list', extra = {} } = {}) => {
    if (!RELIEFWEB_APPNAME) {
        throw new HttpError(503, 'RELIEFWEB_APPNAME is not set on the server. Request an approved appname at https://apidoc.reliefweb.int/ and add it as an environment variable.');
    }
    const params = new URLSearchParams({
        appname: RELIEFWEB_APPNAME,
        profile,
        preset: 'latest',
        limit: String(limit),
        ...extra,
    });
    if (query) {
        params.append('query[value]', query);
        params.append('query[operator]', 'AND');
    }
    try {
        const { data } = await http.get(`${RELIEFWEB_BASE_URL}/${endpoint}?${params.toString()}`);
        return data;
    } catch (error) {
        throw new HttpError(502, `ReliefWeb ${endpoint} request failed (${describeUpstreamError(error)})`);
    }
};

const INDIA_QUERY = `country.id:${RELIEFWEB_INDIA_COUNTRY_ID}`;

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
    const summary = await cached('disasters:summary', TEN_MINUTES, async () => {
        const [all, ongoing] = await Promise.all([
            reliefWebGet('disasters', { query: INDIA_QUERY, limit: 1 }),
            reliefWebGet('disasters', { query: `${INDIA_QUERY} AND status:current`, limit: 1 }),
        ]);
        return { total: all.totalCount, ongoing: ongoing.totalCount };
    });
    res.json(summary);
}));

app.get('/jobs', route(async (req, res) => {
    const jobs = await cached('jobs', TEN_MINUTES, async () => {
        const data = await reliefWebGet('jobs', { query: INDIA_QUERY, limit: 30 });
        return (data.data || []).map(job => {
            const fields = job.fields || {};
            return {
                id: job.id,
                title: fields.title,
                source: fields.source?.[0]?.name || 'Unknown employer',
                closing: fields.date?.closing || null,
                url: fields.url,
            };
        }).filter(job => job.title && job.url);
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
    const [openweather, openMeteo, reliefweb] = await Promise.all([
        check(() => openWeatherCurrent(28.61, 77.21)),
        check(() => openMeteoCurrent(28.61, 77.21)),
        check(() => reliefWebGet('disasters', { query: INDIA_QUERY, limit: 1 })),
    ]);
    res.json({
        status: 'up',
        config: {
            openweatherKeySet: Boolean(OPENWEATHER_API_KEY),
            reliefwebAppnameSet: Boolean(RELIEFWEB_APPNAME),
        },
        upstreams: { openweather, openMeteo, reliefweb },
    });
}));

app.use((req, res) => {
    res.status(404).json({ error: `No route for ${req.method} ${req.path}` });
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
