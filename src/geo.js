// Rider locations in Redis GEO. Pings every 5 s; riders silent for 60 s go offline.
const { Redis } = require('ioredis');
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: null });
const OFFLINE_AFTER_MS = 60_000;
const ping = async (riderId, lat, lng) => {
  await redis.multi().geoadd('riders:geo', lng, lat, riderId).zadd('riders:seen', Date.now(), riderId).exec();
};
const position = async (riderId) => {
  const [p] = await redis.geopos('riders:geo', riderId);
  return p ? { lat: Number(p[1]), lng: Number(p[0]) } : null;
};
// Nearest online riders within radiusKm, closest first.
const nearby = async (lat, lng, radiusKm, count = 20) => {
  const rows = await redis.geosearch('riders:geo', 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', count, 'WITHDIST');
  return rows.map(([id, dist]) => ({ riderId: id, distanceKm: Number(dist) }));
};
const sweepOffline = async () => {
  const stale = await redis.zrangebyscore('riders:seen', 0, Date.now() - OFFLINE_AFTER_MS);
  if (stale.length) await redis.multi().zrem('riders:geo', ...stale).zrem('riders:seen', ...stale).exec();
  return stale.length;
};
const isOnline = async (riderId) => (Number(await redis.zscore('riders:seen', riderId)) || 0) > Date.now() - OFFLINE_AFTER_MS;
module.exports = { redis, ping, position, nearby, sweepOffline, isOnline, OFFLINE_AFTER_MS };
