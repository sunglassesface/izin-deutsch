import handler from '../../[...route].js';

export default function apiRoute(req, res) {
  req.query = { ...(req.query || {}), route: ["security","verify-demo"] };
  return handler(req, res);
}
