const catalyst = require('zcatalyst-sdk-node');

const DESK_DOMAIN = 'desk.zoho.in';
const DESK_API_BASE = `https://${DESK_DOMAIN}/api/v1`;
const CREATOR_API_URL = 'https://www.zohoapis.in/creator/v2.1/data/zohointranet/global-qa/form/Churn_Radar';
const FETCH_TIMEOUT_MS = 15000;
const CRM_API_DOMAIN = 'www.zohoapis.in';
const CRM_MODULE_API_NAME = 'Subscriptions';
const CRM_DOMAIN_FIELD_API_NAME = 'Domain';

// Domains considered internal/forwarding — CRM search should use to/cc instead
const INTERNAL_DOMAINS = ['zohocorp.com', 'eu.zohocorp.com'];

// Check if a domain (or full email) should be treated as internal
// Covers: zohocorp.com, eu.zohocorp.com, and support@zoho*.com addresses
function isInternalAddress(emailOrDomain) {
  if (!emailOrDomain) return false;
  const lower = emailOrDomain.toLowerCase().trim();

  // Extract domain and local part
  const atIdx = lower.lastIndexOf('@');
  let domain, localPart;
  if (atIdx !== -1) {
    domain = lower.slice(atIdx + 1);
    localPart = lower.slice(0, atIdx);
  } else {
    domain = lower;
    localPart = '';
  }

  // Check explicit internal domains
  if (INTERNAL_DOMAINS.includes(domain)) return true;

  // Full email: support@zoho*.com pattern (e.g. support@zohoone.com, support@zohocrm.com)
  if (localPart === 'support' && domain.startsWith('zoho') && domain.endsWith('.com')) return true;

  return false;
}

// Free/public email domains — search by full email address instead of domain
const FREE_EMAIL_DOMAINS = ['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'aol.com', 'icloud.com', 'protonmail.com', 'zoho.com'];

async function fetchWithTimeout(url, opts = {}, timeout = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, Object.assign({}, opts, { signal: controller.signal }));
    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch (e) { parsed = text; }
    return { ok: res.ok, status: res.status, body: parsed, text };
  } catch (err) {
    if (err.name === 'AbortError') return { ok: false, status: 408, body: { error: 'timeout' }, text: '' };
    return { ok: false, status: 500, body: { error: String(err) }, text: '' };
  } finally {
    clearTimeout(id);
  }
}

async function obtainToken(app) {
  try {
    const datastore = app.datastore();
    const table = datastore.table('Token_Management');
    const existingRows = await table.getPagedRows({ maxRows: 1 });
    if (!existingRows.data || existingRows.data.length === 0) {
      throw new Error('No access token found in Token_Management table');
    }
    const token = existingRows.data[0].Accesstoken;
    return token;
  } catch (e) {
    console.error('Failed to obtain token:', e);
    throw e;
  }
}

async function obtainCRMToken(app, inputDomain) {
  try {
    const datastore = app.datastore();
    const table = datastore.table('crm_token_management');
    const domain = inputDomain.includes('@') ? inputDomain.split('@')[1].toLowerCase() : inputDomain.toLowerCase();

    const existingRows = await table.getPagedRows({
      search: { domain: domain }
    });
    if (!existingRows.data || existingRows.data.length === 0) {
      throw new Error(`No CRM access token found for domain: ${domain}`);
    }
    const token = existingRows.data[0].Accesstoken;
    return { token };
  } catch (e) {
    console.error('Failed to obtain CRM token:', e);
    return { token: null };
  }
}

async function getCRMSubscriptions(token, domain, fullEmail) {
  try {
    const domainValue = domain.includes('@') ? domain.split('@')[1] : domain;
    const isFreeEmail = FREE_EMAIL_DOMAINS.includes(domainValue.toLowerCase());

    // For free email domains (gmail etc.), search by full email address in Email field
    // For business domains, search by Domain field
    let criteria;
    if (isFreeEmail && fullEmail) {
      criteria = `(Email:equals:${fullEmail})`;
      console.log(`Free email domain detected — searching by Email: ${fullEmail}`);
    } else {
      criteria = `(${CRM_DOMAIN_FIELD_API_NAME}:equals:${domainValue})`;
      console.log(`Searching CRM subscriptions for domain: ${domainValue}`);
    }

    const encodedCriteria = encodeURIComponent(criteria);

    let allRecords = [];
    let page = 1;
    const perPage = 200;
    let moreRecords = true;

    while (moreRecords && allRecords.length < 2000) {
      const url = `https://${CRM_API_DOMAIN}/crm/v8/${CRM_MODULE_API_NAME}/search?criteria=${encodedCriteria}&page=${page}&per_page=${perPage}`;

      const res = await fetchWithTimeout(url, {
        method: 'GET',
        headers: {
          Authorization: `Zoho-oauthtoken ${token}`
        }
      }, FETCH_TIMEOUT_MS);

      if (!res.ok) {
        console.error('CRM API failed:', res.status, res.body);
        return [];
      }

      const body = res.body;

      if (body && body.data && Array.isArray(body.data)) {
        allRecords = allRecords.concat(body.data);
      }

      moreRecords = body.info?.more_records || false;
      page++;
    }

    // If no results found and it's a business domain (not free/internal),
    // fallback: search Email_Recipients field with domain contains
    if (allRecords.length === 0 && !isFreeEmail && !INTERNAL_DOMAINS.includes(domainValue.toLowerCase())) {
      console.log(`No subscriptions found by Domain — falling back to Email_Recipients starts_with: ${domainValue}`);
      const fallbackCriteria = encodeURIComponent(`(Email_Recipients:starts_with:${domainValue})`);
      page = 1;
      moreRecords = true;

      while (moreRecords && allRecords.length < 2000) {
        const url = `https://${CRM_API_DOMAIN}/crm/v8/${CRM_MODULE_API_NAME}/search?criteria=${fallbackCriteria}&page=${page}&per_page=${perPage}`;

        const res = await fetchWithTimeout(url, {
          method: 'GET',
          headers: {
            Authorization: `Zoho-oauthtoken ${token}`
          }
        }, FETCH_TIMEOUT_MS);

        if (!res.ok) {
          console.error('CRM API (Email_Recipients fallback) failed:', res.status, res.body);
          return [];
        }

        const body = res.body;

        if (body && body.data && Array.isArray(body.data)) {
          allRecords = allRecords.concat(body.data);
        }

        moreRecords = body.info?.more_records || false;
        page++;
      }

      console.log(`Email_Recipients fallback found: ${allRecords.length} records`);
    }

    return allRecords;
  } catch (err) {
    console.error('Error fetching CRM subscriptions:', err);
    return [];
  }
}

function processActiveSubscriptions(subscriptions) {
  const activeSubscriptions = subscriptions.filter(sub => sub.Status === 'Active');

  const activeServices = [...new Set(
    activeSubscriptions
      .filter(sub => sub.Zoho_Service && sub.Zoho_Service.name)
      .map(sub => sub.Zoho_Service.name)
  )];

  const totalRenewalAmount = activeSubscriptions.reduce((sum, sub) => {
    const renewalAmount = parseFloat(sub.ARR) || 0;
    return sum + renewalAmount;
  }, 0);

  let formattedAmount = '';
  if (totalRenewalAmount === 0) {
    formattedAmount = '0';
  } else if (totalRenewalAmount < 5000) {
    formattedAmount = 'Less than 5k';
  } else if (totalRenewalAmount >= 5000 && totalRenewalAmount < 10000) {
    formattedAmount = 'Greater than 5k';
  } else {
    formattedAmount = 'Greater than 10k';
  }

  // Collect unique Account_Managed_By values across active subscriptions
  const managedByValues = [...new Set(
    activeSubscriptions
      .filter(sub => sub.Account_Managed_By && sub.Account_Managed_By.trim())
      .map(sub => sub.Account_Managed_By.trim())
  )];

  // Collect unique Owner names across active subscriptions
  const ownerNames = [...new Set(
    activeSubscriptions
      .filter(sub => sub.Owner && sub.Owner.name)
      .map(sub => sub.Owner.name.trim())
  )];

  // Collect unique Owner emails across active subscriptions
  const ownerEmails = [...new Set(
    activeSubscriptions
      .filter(sub => sub.Owner && sub.Owner.email)
      .map(sub => sub.Owner.email.trim())
  )];

  // Collect unique Country values across active subscriptions
  const countryValues = [...new Set(
    activeSubscriptions
      .filter(sub => sub.Country && sub.Country.trim())
      .map(sub => sub.Country.trim())
  )];

  // Collect unique Region values across active subscriptions
  const regionValues = [...new Set(
    activeSubscriptions
      .filter(sub => sub.Region && sub.Region.trim())
      .map(sub => sub.Region.trim())
  )];

  // Collect unique Usage_Level values across active subscriptions
  const usageLevelValues = [...new Set(
    activeSubscriptions
      .filter(sub => sub.Usage_Level && sub.Usage_Level.trim())
      .map(sub => sub.Usage_Level.trim())
  )];

  return {
    activeServices: activeServices.join(', ') || 'None',
    totalRenewalAmount: formattedAmount,
    rawRenewalAmount: totalRenewalAmount,
    activeCount: activeSubscriptions.length,
    managedBy: managedByValues.join(', ') || '',
    accountOwnerName: ownerNames.join(', ') || '',
    accountOwnerEmail: ownerEmails.join(', ') || '',
    country: countryValues.join(', ') || '',
    region: regionValues.join(', ') || '',
    usageLevel: usageLevelValues.join(', ') || ''
  };
}

/**
 * Extracts the domain from an email address string.
 * Returns null if extraction fails.
 */
function extractDomain(email) {
  if (!email) return null;
  const addr = email.trim();
  const atIdx = addr.lastIndexOf('@');
  if (atIdx === -1) return null;
  return addr.slice(atIdx + 1).toLowerCase();
}

/**
 * Given the from/to/cc email strings from the ticket payload, determine which
 * domain should be used for the CRM lookup.
 *
 * Rules:
 *  - If the "from" domain is an internal Zoho domain (zohocorp.com / eu.zohocorp.com),
 *    the ticket is likely an internal forward — use the first non-internal domain
 *    found in the "to" or "cc" addresses instead.
 *  - Otherwise use the "from" domain.
 */
function resolveCRMLookupDomain(fromEmail, toEmail, ccEmail) {
  const fromDomain = extractDomain(fromEmail);

  if (fromDomain && !isInternalAddress(fromEmail)) {
    return { domain: fromDomain, email: fromEmail.trim() };
  }

  // from is internal (or absent) — search to/cc for an external domain
  console.log(`"from" address "${fromEmail}" is internal — checking to/cc addresses`);

  const candidates = [];

  // "to" and "cc" can be comma-separated lists of addresses
  [toEmail, ccEmail].forEach(field => {
    if (!field) return;
    field.split(',').forEach(addr => {
      const trimmed = addr.trim();
      // Extract clean email from formats like "Name <email@domain.com>"
      const angleMatch = trimmed.match(/<([^>]+)>/);
      const email = angleMatch ? angleMatch[1].trim() : trimmed;
      if (email && !isInternalAddress(email)) {
        candidates.push(email);
      }
    });
  });

  if (candidates.length > 0) {
    const email = candidates[0];
    const domain = extractDomain(email);
    return { domain, email };
  }

  // Fall back to the from domain even if internal
  return { domain: fromDomain, email: fromEmail ? fromEmail.trim() : '' };
}

/**
 * Submits a Churn Radar entry via the Creator API.
 */
async function submitChurnRadarEntry(token, data) {
  const res = await fetchWithTimeout(CREATOR_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Zoho-oauthtoken ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ data })
  }, FETCH_TIMEOUT_MS);

  if (!res.ok) {
    console.error('Creator API submission failed:', res.status, res.body);
    throw new Error(`Creator API error ${res.status}`);
  }

  return res.body;
}

/**
 * Main Catalyst function handler.
 *
 * Expects a JSON payload with:
 *   - ticketId   : Desk ticket ID
 *   - fromEmail  : ticket "from" address
 *   - toEmail    : ticket "to" address(es), comma-separated
 *   - ccEmail    : ticket "cc" address(es), comma-separated
 *   - subject    : ticket subject (optional)
 */
module.exports = async (context, basicIO) => {
  try {
    const app = catalyst.initialize(context);

    // Parse the incoming payload
    const rawBody = basicIO.getArgument('payload') || basicIO.getArgument('body') || '{}';
    let payload;
    try { payload = JSON.parse(rawBody); } catch (parseErr) {
      console.error('Failed to parse payload JSON:', parseErr.message, '| Raw body:', rawBody.slice(0, 200));
      basicIO.write(JSON.stringify({ status: 'error', message: 'Invalid JSON payload' }));
      return;
    }

    const ticketId   = payload.ticketId   || '';
    const fromEmail  = payload.fromEmail  || payload.from || '';
    const toEmail    = payload.toEmail    || payload.to   || '';
    const ccEmail    = payload.ccEmail    || payload.cc   || '';
    const subject    = payload.subject    || '';

    console.log(`Processing churn radar for ticket: ${ticketId}, from: ${fromEmail}`);

    // Determine the domain to use for CRM lookup
    const { domain, email: resolvedEmail } = resolveCRMLookupDomain(fromEmail, toEmail, ccEmail);

    if (!domain) {
      const result = { status: 'error', message: 'No valid customer domain found in ticket addresses' };
      basicIO.write(JSON.stringify(result));
      return;
    }

    console.log(`Resolved CRM lookup domain: ${domain} (email: ${resolvedEmail})`);

    // Obtain Desk token for Creator API submission
    const deskToken = await obtainToken(app);

    // Obtain CRM token for subscription lookup
    const { token: crmToken } = await obtainCRMToken(app, domain);

    let subscriptionData = null;
    if (crmToken) {
      const subscriptions = await getCRMSubscriptions(crmToken, domain, resolvedEmail);
      subscriptionData = processActiveSubscriptions(subscriptions);
      console.log(`Found ${subscriptionData.activeCount} active subscriptions for ${domain}`);
    } else {
      console.warn(`No CRM token available for domain: ${domain} — skipping subscription lookup`);
    }

    // Submit to Churn Radar Creator form
    const creatorData = {
      Ticket_ID:         ticketId,
      Customer_Domain:   domain,
      Customer_Email:    resolvedEmail,
      Subject:           subject,
      Active_Services:   subscriptionData ? subscriptionData.activeServices   : '',
      Renewal_Amount:    subscriptionData ? subscriptionData.totalRenewalAmount : '',
      Active_Count:      subscriptionData ? subscriptionData.activeCount        : 0,
      Managed_By:        subscriptionData ? subscriptionData.managedBy          : '',
      Account_Owner:     subscriptionData ? subscriptionData.accountOwnerName   : '',
      Account_Owner_Email: subscriptionData ? subscriptionData.accountOwnerEmail : '',
      Country:           subscriptionData ? subscriptionData.country             : '',
      Region:            subscriptionData ? subscriptionData.region              : '',
      Usage_Level:       subscriptionData ? subscriptionData.usageLevel          : ''
    };

    await submitChurnRadarEntry(deskToken, creatorData);
    console.log(`Churn Radar entry submitted for ticket ${ticketId}`);

    basicIO.write(JSON.stringify({
      status: 'success',
      domain,
      email: resolvedEmail,
      subscriptions: subscriptionData
    }));
  } catch (err) {
    console.error('Churn Radar handler error:', err);
    basicIO.write(JSON.stringify({ status: 'error', message: String(err) }));
  }
};
