/**
 * Dashboard login: POST /api/admin-auth/login { username, password }
 * -> { token, role, username, expires_at }  (see lib/adminAuth.js)
 */

const { login } = require('../lib/adminAuth');

module.exports = async function adminAuthRoutes(fastify) {
  fastify.post('/login', async (request, reply) => {
    const { username, password } = request.body || {};
    const result = login(username, password, request.ip);
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    return {
      token: result.token,
      role: result.role,
      username: result.username,
      expires_at: result.expiresAt,
    };
  });
};
