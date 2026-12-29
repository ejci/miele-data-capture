import { jest } from '@jest/globals';

jest.unstable_mockModule('axios', () => ({
  default: {
    post: jest.fn().mockResolvedValue({ data: { access_token: '123' } }),
    get: jest.fn().mockResolvedValue({ 
      data: { 
        '1234': { 
          ident: { 
            deviceName: 'Oven',
            type: { value_localized: 'Oven' },
            deviceIdentLabel: { techType: 'H 7860 BP' }
          }, 
          state: { status: { value_raw: 5 }, programPhase: { value_raw: 2 } }
        } 
      }
    })
  }
}));

jest.unstable_mockModule('fs/promises', () => ({
  default: {
    readFile: jest.fn().mockResolvedValue(JSON.stringify({ access_token: '123', refresh_token: '456', obtained_at: Date.now(), expires_in: 3600 })),
    writeFile: jest.fn().mockResolvedValue(),
    mkdir: jest.fn().mockResolvedValue()
  }
}));

describe('Miele API', () => {
  let miele;
  let axios;
  
  beforeEach(async () => {
    jest.clearAllMocks();
    miele = await import('../src/miele.js');
    axios = (await import('axios')).default;
  });

  it('generates correct auth URL', () => {
    const url = miele.generateAuthUrl();
    expect(url).toContain('https://auth.domestic.miele-iot.com');
  });

  it('loads tokens properly', async () => {
    const tokens = await miele.loadTokens();
    expect(tokens.access_token).toBe('123');
  });

  it('exchanges code for token', async () => {
    const tokens = await miele.exchangeCodeForTokens('code123');
    expect(axios.post).toHaveBeenCalled();
    expect(tokens.access_token).toBe('123');
  });
  
  it('keeps new tokens in memory when saving them fails', async () => {
    const fs = (await import('fs/promises')).default;
    fs.writeFile.mockRejectedValueOnce(new Error('disk full'));
    axios.post.mockResolvedValueOnce({ data: { access_token: 'new', refresh_token: 'rotated' } });
    await miele.exchangeCodeForTokens('code123');
    await miele.refreshTokens();
    expect(axios.post.mock.calls[1][1]).toContain('refresh_token=rotated');
  });

  it('maps bulk filling levels and new fields', async () => {
    const devices = { '1234': { state: {
      ProgramID: { value_raw: 1, value_localized: 'Cottons' },
      temperature: [{ value_raw: 400 }, { value_raw: -32768 }],
      startTime: [1, 30],
      signalDoor: false
    } } };
    const levels = [{ deviceId: '1234', fillingLevels: { twinDosContainer1FillingLevel: 63, saltFillingLevel: null } }];
    axios.get.mockImplementationOnce(async () => ({ data: devices }))
      .mockImplementationOnce(async () => ({ data: levels }));
    await miele.loadTokens();

    const [device] = await miele.fetchDevices();

    expect(axios.get.mock.calls[1][0]).toMatch(/\/devices\/fillingLevels$/);
    expect(device.fillingLevels).toEqual({ twinDosContainer1FillingLevel: 63 });
    expect(device).toMatchObject({
      programId: 1, programId_localized: 'Cottons', temperature: [4, null], startTime: 5400, signalDoor: false
    });
  });

  it('drops every form of the "no value" temperature', async () => {
    const temperature = [-32768, -32766, -3276800, -3276600, 6000].map((value_raw) => ({ value_raw }));
    axios.get.mockImplementationOnce(async () => ({ data: { '1234': { state: { temperature } } } }))
      .mockImplementationOnce(async () => ({ data: [] }));
    await miele.loadTokens();

    const [device] = await miele.fetchDevices();

    expect(device.temperature).toEqual([null, null, null, null, 60]);
  });

  it('leaves out elapsed and remaining time when an appliance is off', async () => {
    const devices = { '1234': { state: { status: { value_raw: 1 }, remainingTime: [0, 10], elapsedTime: [2, 54] } } };
    axios.get.mockImplementationOnce(async () => ({ data: devices }))
      .mockImplementationOnce(async () => ({ data: [] }));
    await miele.loadTokens();

    const [device] = await miele.fetchDevices();

    expect(device.remainingTime).toBeUndefined();
    expect(device.elapsedTime).toBeUndefined();
  });

  it('fetches devices and maps them correctly', async () => {
    await miele.loadTokens(); // Sets internal state
    const devices = await miele.fetchDevices();
    expect(axios.get).toHaveBeenCalled();
    expect(devices).toHaveLength(1);
    expect(devices[0].model_name).toBe('Oven H 7860 BP');
    expect(devices[0].status).toBe(5);
    expect(devices[0].programPhase).toBe(2);
  });
});
