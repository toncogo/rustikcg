const authService = require('../services/auth.service');
const mfa = require('../services/mfa.service');
const env = require('../config/env');
const {
  validateRegistration,
  validateLogin,
  validateMfa,
  validateEmailToken,
  validateResend
} = require('../utils/validation');

async function register(req, res) {
  await authService.register(validateRegistration(req.body));
  res.status(202).json({
    status: 'VERIFICATION_REQUIRED',
    message: 'Cadastro recebido. Se a conta ainda precisar de confirmação, enviaremos um código para o e-mail informado.'
  });
}

async function verifyEmail(req, res) {
  const sessionJwt = await authService.verifyEmail(validateEmailToken(req.body));
  res.set('Cache-Control', 'no-store');
  if (sessionJwt) setSessionCookie(res, sessionJwt);
  res.status(200).json({
    status: 'EMAIL_VERIFIED',
    authenticated: Boolean(sessionJwt),
    message: 'E-mail confirmado.'
  });
}

async function login(req, res) {
  const { sessionJwt, method, mfaToken } = await authService.login(validateLogin(req.body));
  res.set('Cache-Control', 'no-store');
  if (sessionJwt) return sendSession(res, sessionJwt);
  res.status(200).json({ requires2FA: true, method, mfaToken });
}

async function verifyLogin(req, res) {
  const sessionJwt = await authService.verifyLogin(validateMfa(req.body, 'login'));
  res.set('Cache-Control', 'no-store');
  sendSession(res, sessionJwt);
}

function setSessionCookie(res, sessionJwt) {
  res.cookie(env.cookieName, sessionJwt, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.nodeEnv === 'production',
    path: '/'
  });
}

function sendSession(res, sessionJwt) {
  setSessionCookie(res, sessionJwt);
  res.status(200).json({ requires2FA: false, status: 'AUTHENTICATED', message: 'Acesso confirmado.' });
}

async function resendToken(req, res) {
  await authService.resendToken(validateResend(req.body));
  res.status(202).json({
    status: 'TOKEN_REQUEST_ACCEPTED',
    message: 'Se a solicitação puder ser atendida, um novo código será enviado. Aguarde pelo menos 60 segundos antes de pedir outro.'
  });
}

function logout(req, res) {
  res.clearCookie(env.cookieName, {
    httpOnly: true,
    sameSite: 'lax',
    secure: env.nodeEnv === 'production',
    path: '/'
  });
  res.status(200).json({ status: 'SIGNED_OUT', message: 'Sessão encerrada.' });
}

async function status(req, res) {
  res.set('Cache-Control', 'no-store').json(await mfa.status(req.auth.userId));
}

async function changeMethod(req, res) {
  await mfa.changeMethod(req.auth.userId, validateMfa(req.body, 'method'));
  res.json(await mfa.status(req.auth.userId));
}

async function setupTotp(req, res) {
  const setup = await mfa.setupTotp(req.auth.userId, validateMfa(req.body, 'setup'));
  res.set('Cache-Control', 'no-store').json(setup);
}

async function confirmTotp(req, res) {
  await mfa.confirmTotp(req.auth.userId, validateMfa(req.body, 'confirm'));
  res.json(await mfa.status(req.auth.userId));
}

module.exports = {
  setSessionCookie,
  register, verifyEmail, login, verifyLogin, resendToken, logout,
  status, changeMethod, setupTotp, confirmTotp
};
