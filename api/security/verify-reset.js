import handler from '../../[...route].js';

export default function apiRoute(req, res) {
  req.query = { ...(req.query || {}), route: ["security","verify-reset"] };
  return handler(req, res);
}
