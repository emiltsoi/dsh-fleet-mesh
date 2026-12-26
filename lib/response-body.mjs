// dsh-fleet-mesh — bounded HTTP response reads.
//
// Ported from mesh-peer-registry PR #4 finding 6: the Python clients did unbounded
// `resp.read()` / `exc.read()`, so a hostile or broken peer could OOM the client.
// `readCappedText` reads at most `maxBytes`; one byte over returns `{truncated:true}`
// and the caller refuses the response. Handles both a real fetch body stream and simple
// test doubles that only implement `text()`.

/**
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<{text:string, truncated:boolean}>}
 */
export async function readCappedText(response, maxBytes) {
	const body = response?.body;
	if (body && typeof body.getReader === 'function') {
		const reader = body.getReader();
		const chunks = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				const chunk = Buffer.from(value);
				total += chunk.length;
				if (total > maxBytes) {
					try {
						await reader.cancel();
					} catch {
						/* best effort */
					}
					return { truncated: true, text: '' };
				}
				chunks.push(chunk);
			}
		} finally {
			try {
				reader.releaseLock?.();
			} catch {
				/* nothing to release */
			}
		}
		return { truncated: false, text: Buffer.concat(chunks).toString('utf8') };
	}
	const text = await response.text().catch(() => '');
	if (Buffer.byteLength(text, 'utf8') > maxBytes) return { truncated: true, text: '' };
	return { truncated: false, text };
}

export default readCappedText;
