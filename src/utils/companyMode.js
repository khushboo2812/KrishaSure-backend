// An "internal" company uses KrishaSure as its own helpdesk (staff raise
// tickets for their own IT/maintenance), so everything about outside
// clients (client organizations, per-client SLAs, contracts, notifying a
// client) is noise. An MSP serves clients, so it shows all of that.
//
// The saved company type is only a starting point: a company that already
// uses a client feature keeps seeing it, whatever its type says — nothing
// should vanish from someone who's relying on it.
function clientFeaturesFor({ companyType, clientOrgCount = 0, notifyCount = 0 }) {
  if (companyType === 'msp') return { companyType, showClientFeatures: true, reason: 'msp' }
  if (clientOrgCount > 0) return { companyType, showClientFeatures: true, reason: 'has_client_orgs' }
  if (notifyCount > 0) return { companyType, showClientFeatures: true, reason: 'has_notify_lists' }
  return { companyType, showClientFeatures: false, reason: 'internal' }
}

async function getCompanyMode(pool, companyId) {
  const company = await pool.query('SELECT companyType FROM Companies WHERE id = $1', [companyId])
  if (company.rows.length === 0) return null
  const counts = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM ClientOrganizations WHERE companyId = $1) AS orgs,
       (SELECT COUNT(*) FROM Tickets WHERE companyId = $1 AND COALESCE(notifyEmails, '') <> '') +
       (SELECT COUNT(*) FROM RecurringJobs WHERE companyId = $1 AND COALESCE(notifyEmails, '') <> '') AS notifies`,
    [companyId]
  )
  return clientFeaturesFor({
    companyType: company.rows[0].companytype,
    clientOrgCount: Number(counts.rows[0].orgs),
    notifyCount: Number(counts.rows[0].notifies)
  })
}

module.exports = { clientFeaturesFor, getCompanyMode }
