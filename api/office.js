import runtime from './runtime.js';
export default function office(req, res) {
  req.url = '/poppy.html';
  return runtime(req, res);
}
