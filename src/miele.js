import fs from 'fs/promises';
import path from 'path';
import axios from 'axios';
import { config } from './config.js';
import { logger } from './logger.js';

const TOKEN_FILE_PATH = path.resolve(process.cwd(), 'data', 'token.json');

const OAUTH_AUTH_URL = 'https://auth.domestic.miele-iot.com/partner/realms/mcs/protocol/openid-connect/auth';
const OAUTH_TOKEN_URL = 'https://auth.domestic.miele-iot.com/partner/realms/mcs/protocol/openid-connect/token';
const API_BASE_URL = 'https://api.mcs3.miele.com/v1';

let currentTokens = null;

export const generateAuthUrl = (redirectUri) => {
  const fallbackUri = `http://localhost:${config.miele.port}/callback`;
  const params = new URLSearchParams({
    client_id: config.miele.clientId,
    response_type: 'code',
    redirect_uri: redirectUri || fallbackUri,
    state: 'miele-auth-state', // In a real prod app, use secure random value
    vg: 'de-DE', // Optional: default locale
    scope: 'openid mcs_thirdparty_read'
  });
  return `${OAUTH_AUTH_URL}?${params.toString()}`;
};

export const loadTokens = async () => {
  try {
    const data = await fs.readFile(TOKEN_FILE_PATH, 'utf-8');
    if (!data || !data.trim()) {
      logger.info('data/token.json is empty. User needs to authenticate via web interface.');
      return null;
    }
    currentTokens = JSON.parse(data);
    logger.info('Tokens loaded from data/token.json');
    return currentTokens;
  } catch (error) {
    if (error.code === 'ENOENT') {
      logger.info('No data/token.json found. User needs to authenticate via web interface.');
    } else {
      logger.error({ err: error }, 'Error reading data/token.json');
    }
    return null;
  }
};

export const saveTokens = async (tokens) => {
  // Add custom timestamp for our own tracking
  const tokenData = {
    ...tokens,
    obtained_at: Date.now(),
  };
  // Keep the tokens in memory even if the write fails: a rotated refresh token
  // would otherwise be lost.
  currentTokens = tokenData;
  try {
    await fs.mkdir(path.dirname(TOKEN_FILE_PATH), { recursive: true });
    await fs.writeFile(TOKEN_FILE_PATH, JSON.stringify(tokenData, null, 2), 'utf-8');
    logger.info('Tokens saved successfully to data/token.json');
  } catch (error) {
    logger.error({ err: error }, 'Failed to save tokens to data/token.json. They will be lost on restart.');
  }
};

export const exchangeCodeForTokens = async (code, redirectUri) => {
  const fallbackUri = `http://localhost:${config.miele.port}/callback`;
  const params = new URLSearchParams({
    client_id: config.miele.clientId,
    client_secret: config.miele.clientSecret,
    code: code,
    redirect_uri: redirectUri || fallbackUri,
    grant_type: 'authorization_code'
  });

  try {
    const response = await axios.post(OAUTH_TOKEN_URL, params.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });
    await saveTokens(response.data);
    return response.data;
  } catch (error) {
    logger.error({ err: error, responseData: error.response?.data }, 'Failed to exchange code for tokens');
    throw error;
  }
};

export const refreshTokens = async () => {
  if (!currentTokens || !currentTokens.refresh_token) {
    throw new Error('No refresh token available');
  }

  const params = new URLSearchParams({
    client_id: config.miele.clientId,
    client_secret: config.miele.clientSecret,
    refresh_token: currentTokens.refresh_token,
    grant_type: 'refresh_token'
  });

  try {
    const response = await axios.post(OAUTH_TOKEN_URL, params.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });
    await saveTokens(response.data);
    logger.info('Token refreshed successfully');
    return response.data;
  } catch (error) {
    logger.error({ err: error, responseData: error.response?.data }, 'Failed to refresh tokens');
    if (error.response?.data?.error === 'invalid_grant') {
      currentTokens = null;
    }
    throw error;
  }
};

const makeAuthenticatedRequest = async (url) => {
  if (!currentTokens || !currentTokens.access_token) {
    throw new Error('Not authenticated. Please login first.');
  }
  logger.debug({ url }, 'Making authenticated request');
  try {
    const response = await axios.get(url, {
      headers: {
        'Authorization': `Bearer ${currentTokens.access_token}`,
        'Accept': 'application/json'
      }
    });
    logger.debug({ fetchResult: 'Success', status: response.status }, 'API Response received');
    return response.data;
  } catch (error) {
    logger.error({ err: error, url }, 'API Request failed');
    if (error.response && error.response.status === 401) {
      logger.info('Access token expired, attempting refresh...');
      await refreshTokens();
      // Retry with new token
      const retryResponse = await axios.get(url, {
        headers: {
          'Authorization': `Bearer ${currentTokens.access_token}`,
          'Accept': 'application/json'
        }
      });
      return retryResponse.data;
    }
    throw error;
  }
};

// [hours, minutes] to seconds
const parseTime = (arr) => (Array.isArray(arr) && arr.length >= 2) ? (arr[0] * 3600 + arr[1] * 60) : undefined;

// Temperatures arrive per zone in hundredths of a degree. -32768 and -32766 mean "no value",
// and show up either as the raw number or only after dividing by 100.
const NO_TEMPERATURE = [-32768, -32766, -327.68, -327.66];
const parseTemperatures = (zones) => (Array.isArray(zones) ? zones : []).map((zone) => {
  const raw = zone?.value_raw;
  if (typeof raw !== 'number') return null;
  const degrees = raw / 100;
  return NO_TEMPERATURE.includes(raw) || NO_TEMPERATURE.includes(degrees) ? null : degrees;
});

const STATUS_OFF = 1;

// One call returns the filling levels of all appliances, keyed here by appliance id
const fetchFillingLevels = async () => {
  try {
    const entries = await makeAuthenticatedRequest(`${API_BASE_URL}/devices/fillingLevels`);
    return Object.fromEntries((Array.isArray(entries) ? entries : []).map(({ deviceId, fillingLevels }) => [
      deviceId,
      Object.fromEntries(Object.entries(fillingLevels || {}).filter(([, value]) => value !== null))
    ]));
  } catch (err) {
    // Filling levels are optional, but a dead refresh token must still stop polling
    if (err.response?.data?.error === 'invalid_grant') throw err;
    logger.debug({ err }, 'Could not fetch filling levels');
    return {};
  }
};

export const fetchDevices = async () => {
  const url = `${API_BASE_URL}/devices`;
  try {
    const devicesMap = await makeAuthenticatedRequest(url);
    const allFillingLevels = await fetchFillingLevels();
    const result = [];
    for (const [id, data] of Object.entries(devicesMap)) {
      const state = data.state || {};
      const ident = data.ident || {};
      const fillingLevels = allFillingLevels[id] || {};

      const status = state.status?.value_raw;
      const status_localized = state.status?.value_localized;

      const programType = state.programType?.value_raw;
      const programType_localized = state.programType?.value_localized;

      const programPhase = state.programPhase?.value_raw;
      const programPhase_localized = state.programPhase?.value_localized;

      // Some appliances keep reporting the last cycle's times after being switched off
      const isOff = status === STATUS_OFF;
      const remainingTime = isOff ? undefined : parseTime(state.remainingTime);
      const elapsedTime = isOff ? undefined : parseTime(state.elapsedTime);
      const startTime = parseTime(state.startTime);

      const ecoFeedback = state.ecoFeedback || {};

      result.push({
        appliance_id: id,
        model_name: (ident.type?.value_localized || 'Unknown device') + ' ' + (ident.deviceIdentLabel?.techType || '------'),
        deviceType: ident.type?.value_localized,
        status,
        status_localized,
        programType,
        programType_localized,
        programPhase,
        programPhase_localized,
        remainingTime,
        elapsedTime,
        startTime,
        programId: state.ProgramID?.value_raw,
        programId_localized: state.ProgramID?.value_localized,
        spinningSpeed: state.spinningSpeed?.value_raw,
        dryingStep: state.dryingStep?.value_raw,
        temperature: parseTemperatures(state.temperature),
        targetTemperature: parseTemperatures(state.targetTemperature),
        coreTemperature: parseTemperatures(state.coreTemperature),
        coreTargetTemperature: parseTemperatures(state.coreTargetTemperature),
        signalInfo: state.signalInfo,
        signalFailure: state.signalFailure,
        signalDoor: state.signalDoor,
        fullRemoteControl: state.remoteEnable?.fullRemoteControl,
        smartGrid: state.remoteEnable?.smartGrid,
        mobileStart: state.remoteEnable?.mobileStart,
        ecoFeedback,
        fillingLevels
      });
    }
    return result;
  } catch (error) {
    logger.error({ err: error }, 'Failed to fetch devices');
    throw error;
  }
};

export const getAuthStatus = () => {
  if (!currentTokens) {
    return {
      authenticated: false,
      accessTokenExists: false,
      refreshTokenExists: false
    };
  }

  const now = Date.now();
  const obtainedAt = currentTokens.obtained_at || now;
  // Usually expires_in is seconds
  const expiresInMs = (currentTokens.expires_in || 0) * 1000;
  const expirationTime = new Date(obtainedAt + expiresInMs);

  return {
    authenticated: true,
    accessTokenExists: !!currentTokens.access_token,
    refreshTokenExists: !!currentTokens.refresh_token,
    tokenExpirationTime: expirationTime.toISOString(),
    obtainedAt: new Date(obtainedAt).toISOString()
  };
};
