import handler from '../[...route].js';

export default function apiRoute(req, res) {
  req.query = { ...(req.query || {}), route: ["auth","logout"] };
  return handler(req, res);
}
