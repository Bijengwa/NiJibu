const knex = require('knex');
const config = require('../../knexfile');

require('pg').types.setTypeParser(1082, (v) => v); // date columns stay YYYY-MM-DD strings (no timezone shift)
module.exports = knex(config[process.env.NODE_ENV || 'development']);
