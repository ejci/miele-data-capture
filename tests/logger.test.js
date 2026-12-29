import { serializeError } from '../src/logger.js';

describe('Logger', () => {
  it('drops request and response details from logged errors', () => {
    const err = new Error('Request failed');
    err.code = 'ERR_BAD_REQUEST';
    err.config = { data: 'client_secret=S1', headers: { Authorization: 'Bearer S2' } };
    err.request = { header: 'S3' };
    err.response = { status: 400, config: err.config };

    const out = serializeError(err);

    expect(JSON.stringify(out)).not.toMatch(/S1|S2|S3/);
    expect(out).toMatchObject({ message: 'Request failed', code: 'ERR_BAD_REQUEST', status: 400 });
  });
});
