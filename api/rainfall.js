// Vercel Serverless Function: /api/rainfall
// Fetches rolling 365-day + current live precipitation from Open-Meteo
// for a 5x4 spatial grid covering Kabupaten Lampung Barat.

const GRID_LATS = [-5.30, -5.16, -5.02, -4.88]; // 4 rows (S -> N)
const GRID_LONS = [103.86, 104.03, 104.20, 104.37, 104.54]; // 5 cols (W -> E)

function formatDate(d) {
  return d.toISOString().slice(0, 10);
}

function buildCoords() {
  const lats = [];
  const lons = [];
  for (const lat of GRID_LATS) {
    for (const lon of GRID_LONS) {
      lats.push(lat);
      lons.push(lon);
    }
  }
  return { lats, lons };
}

async function fetchJson(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} from ${url}`);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  const bypassCache = req.query && req.query.refresh === "1";
  if (!bypassCache) {
    // Cache at Vercel Edge CDN for 30 minutes, serve stale while revalidating for 1 hour
    res.setHeader("Cache-Control", "s-maxage=1800, stale-while-revalidate=3600");
  } else {
    res.setHeader("Cache-Control", "no-store");
  }

  try {
    const { lats, lons } = buildCoords();
    const latStr = lats.join(",");
    const lonStr = lons.join(",");

    const now = new Date();
    const archiveEnd = new Date(now.getTime() - 92 * 86400 * 1000);
    const archiveStart = new Date(now.getTime() - 365 * 86400 * 1000);

    const forecastUrl =
      `https://api.open-meteo.com/v1/forecast?latitude=${latStr}&longitude=${lonStr}` +
      `&past_days=92&forecast_days=1&daily=precipitation_sum&current=precipitation,rain,temperature_2m&timezone=Asia%2FJakarta`;

    const archiveUrl =
      `https://archive-api.open-meteo.com/v1/archive?latitude=${latStr}&longitude=${lonStr}` +
      `&start_date=${formatDate(archiveStart)}&end_date=${formatDate(archiveEnd)}` +
      `&daily=precipitation_sum&timezone=Asia%2FJakarta`;

    const [forecastData, archiveData] = await Promise.all([
      fetchJson(forecastUrl, 8500),
      fetchJson(archiveUrl, 8500).catch(() => null),
    ]);

    const forecastArr = Array.isArray(forecastData) ? forecastData : [forecastData];
    const archiveArr = archiveData
      ? Array.isArray(archiveData)
        ? archiveData
        : [archiveData]
      : null;

    const points = forecastArr.map((fc, idx) => {
      const dailyPrecip = (fc.daily && fc.daily.precipitation_sum) || [];
      const recent92 = dailyPrecip.reduce((acc, v) => acc + (Number(v) || 0), 0);
      const last30 = dailyPrecip.slice(-30).reduce((acc, v) => acc + (Number(v) || 0), 0);
      const todayMm = dailyPrecip.length ? Number(dailyPrecip[dailyPrecip.length - 1]) || 0 : 0;
      const currentMmHr = fc.current ? Number(fc.current.precipitation) || 0 : 0;
      const tempC = fc.current ? Number(fc.current.temperature_2m) : null;

      let annualMm = 0;
      let method = "rolling_365d";

      if (archiveArr && archiveArr[idx] && archiveArr[idx].daily && archiveArr[idx].daily.precipitation_sum) {
        const archSum = archiveArr[idx].daily.precipitation_sum.reduce(
          (acc, v) => acc + (Number(v) || 0),
          0
        );
        annualMm = archSum + recent92;
      } else {
        // Fallback: annualize 92-day sum if archive API is temporarily unavailable
        annualMm = recent92 * (365 / Math.max(dailyPrecip.length, 1));
        method = "annualized_92d";
      }

      return {
        lat: lats[idx],
        lon: lons[idx],
        annualMm: Math.round(annualMm * 10) / 10,
        last30dMm: Math.round(last30 * 10) / 10,
        todayMm: Math.round(todayMm * 10) / 10,
        currentMmHr: Math.round(currentMmHr * 100) / 100,
        tempC: tempC !== null && !Number.isNaN(tempC) ? Math.round(tempC * 10) / 10 : null,
        method,
      };
    });

    const annualValues = points.map((p) => p.annualMm);
    const avgAnnual =
      Math.round((annualValues.reduce((a, b) => a + b, 0) / points.length) * 10) / 10;

    return res.status(200).json({
      ok: true,
      source: "Open-Meteo (ERA5 Archive + Live Forecast)",
      updatedAt: new Date().toISOString(),
      gridSize: { rows: GRID_LATS.length, cols: GRID_LONS.length },
      summary: {
        avgAnnualMm: avgAnnual,
        minAnnualMm: Math.min(...annualValues),
        maxAnnualMm: Math.max(...annualValues),
        avgCurrentMmHr:
          Math.round(
            (points.reduce((a, b) => a + b.currentMmHr, 0) / points.length) * 100
          ) / 100,
      },
      points,
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      error: err.message || "Gagal mengambil data Open-Meteo",
      updatedAt: new Date().toISOString(),
    });
  }
};
