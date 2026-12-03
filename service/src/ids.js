const { randomUUID } = require("node:crypto");

// Opaque, prefixed by the kind of thing they name, as the contract states:
// dlg_ for a delegation, cnf_ for a confirmation.
function newId(prefix) {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

module.exports = { newId };
