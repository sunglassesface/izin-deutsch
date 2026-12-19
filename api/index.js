import handler from './[...route].js';

export default function apiRouter(req, res) {
  const route = req.query?.route;
  req.query = { ...(req.query || {}), route: route || '' };
  return handler(req, res);
}
