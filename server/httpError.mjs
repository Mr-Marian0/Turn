/** An Error carrying the HTTP status the request handler should answer with. */
export function httpErr(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
