/**
 * A `fetch` that is safe to hold on an object.
 *
 * ═══ WORKERD REJECTS A DETACHED `fetch`, AND SAYS SO AT ZERO MILLISECONDS ═══
 * The global `fetch` must not run with some other object as its receiver. A class
 * that writes `this.#fetch = fetch` and then calls `this.#fetch(url)` passes the
 * instance as the receiver, which throws
 * `TypeError: Illegal invocation: function called with incorrect this reference`
 * BEFORE a packet leaves the isolate.
 *
 * Measured 2026-12-17 from a worker running inside Cloudflare, against two of this
 * shop's own providers:
 *
 *   api.fezdelivery.co   detached: TypeError at 0ms      bound: HTTP 400 at 119ms
 *   api.paystack.co      detached: TypeError at 0ms      bound: HTTP 401 at 58ms
 *
 * Both hosts were reachable the entire time. What looked like an unreachable courier
 * was a request that was never attempted, and the sentence the adapter published —
 * "Fez Delivery could not be reached" — was true of the network and false about the
 * cause. The same shape sits in the Paystack and Flutterwave providers, where it
 * surfaces as a `network` failure on a payment attempt.
 *
 * ═══ WHY THIS SURVIVED ═══
 * Every test for every one of those clients injects a transport, so the `?? fetch`
 * default — the ONLY branch production takes — has never been executed by a test.
 * A suite that always supplies its own fake cannot see a broken default, and Node
 * does not have this restriction, so reproducing it needs a real workerd. If you
 * add a client that calls the network, take the default from here and add the
 * receiver assertion the existing suites are missing.
 */
export const globalFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);
