import handler from '../../../[...route].js';

export default function apiRoute(req, res) {
  req.query = { ...(req.query || {}), route: ["admin","users",String(req.query?.id || "")] };
  return handler(req, res);
}
