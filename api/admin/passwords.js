import handler from '../../[...route].js';

export default function apiRoute(req, res) {
  req.query = { ...(req.query || {}), route: ["admin","passwords"] };
  return handler(req, res);
}
