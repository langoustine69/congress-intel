import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { z } from 'zod';

const CONGRESS_API_BASE = 'https://api.congress.gov/v3';
const API_KEY = process.env.CONGRESS_API_KEY || 'DEMO_KEY';

const agent = await createAgent({
  name: 'congress-intel',
  version: '1.0.0',
  description: 'US Congress legislative intelligence - bills, members, votes, and policy tracking via Congress.gov API',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// Helper: Fetch from Congress.gov API
async function fetchCongress(endpoint: string, params: Record<string, string> = {}) {
  const url = new URL(`${CONGRESS_API_BASE}${endpoint}`);
  url.searchParams.set('api_key', API_KEY);
  url.searchParams.set('format', 'json');
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  
  const response = await fetch(url.toString());
  if (!response.ok) throw new Error(`Congress API error: ${response.status}`);
  return response.json();
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of current Congress activity - try before you buy',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const [billsData, membersData] = await Promise.all([
      fetchCongress('/bill', { limit: '5' }),
      fetchCongress('/member', { limit: '5' }),
    ]);
    
    return {
      output: {
        currentCongress: 119, // 2025-2027
        recentBills: billsData.bills?.slice(0, 3).map((b: any) => ({
          number: `${b.type}${b.number}`,
          title: b.title?.substring(0, 100),
          chamber: b.originChamber,
        })) || [],
        sampleMembers: membersData.members?.slice(0, 3).map((m: any) => ({
          name: m.name,
          state: m.state,
          party: m.partyName,
        })) || [],
        fetchedAt: new Date().toISOString(),
        dataSource: 'Congress.gov API (live)',
        availableEndpoints: ['bill-search', 'member-lookup', 'recent-legislation', 'bill-details', 'policy-report'],
      },
    };
  },
});

// === PAID ENDPOINT 1 ($0.001): Bill Search ===
addEntrypoint({
  key: 'bill-search',
  description: 'Search bills by keyword, congress number, or type',
  input: z.object({
    query: z.string().optional().describe('Search keyword'),
    congress: z.number().optional().default(119).describe('Congress number (current: 119)'),
    type: z.enum(['hr', 's', 'hjres', 'sjres', 'hconres', 'sconres', 'hres', 'sres']).optional().describe('Bill type'),
    limit: z.number().optional().default(10).describe('Max results (1-50)'),
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const { query, congress, type, limit } = ctx.input;
    
    let endpoint = '/bill';
    if (congress && type) {
      endpoint = `/bill/${congress}/${type}`;
    } else if (congress) {
      endpoint = `/bill/${congress}`;
    }
    
    const data = await fetchCongress(endpoint, { limit: String(Math.min(limit, 50)) });
    
    const bills = (data.bills || []).filter((b: any) => {
      if (!query) return true;
      const searchText = `${b.title} ${b.number}`.toLowerCase();
      return searchText.includes(query.toLowerCase());
    });
    
    return {
      output: {
        query,
        congress,
        type,
        count: bills.length,
        bills: bills.slice(0, limit).map((b: any) => ({
          number: `${b.type}${b.number}`,
          title: b.title,
          chamber: b.originChamber,
          latestAction: b.latestAction?.text,
          actionDate: b.latestAction?.actionDate,
          url: b.url,
        })),
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 2 ($0.002): Member Lookup ===
addEntrypoint({
  key: 'member-lookup',
  description: 'Find Congress members by name, state, or party',
  input: z.object({
    name: z.string().optional().describe('Member name to search'),
    state: z.string().optional().describe('Two-letter state code'),
    party: z.enum(['Democratic', 'Republican', 'Independent']).optional(),
    limit: z.number().optional().default(10),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const { name, state, party, limit } = ctx.input;
    
    const data = await fetchCongress('/member', { limit: '100', currentMember: 'true' });
    
    let members = data.members || [];
    
    if (name) {
      members = members.filter((m: any) => 
        m.name?.toLowerCase().includes(name.toLowerCase())
      );
    }
    if (state) {
      members = members.filter((m: any) => 
        m.state?.toUpperCase() === state.toUpperCase()
      );
    }
    if (party) {
      members = members.filter((m: any) => m.partyName === party);
    }
    
    return {
      output: {
        filters: { name, state, party },
        count: members.length,
        members: members.slice(0, limit).map((m: any) => ({
          bioguideId: m.bioguideId,
          name: m.name,
          state: m.state,
          district: m.district,
          party: m.partyName,
          chamber: m.terms?.item?.[0]?.chamber,
          url: m.url,
        })),
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 3 ($0.002): Recent Legislation ===
addEntrypoint({
  key: 'recent-legislation',
  description: 'Get recently introduced or acted-upon legislation',
  input: z.object({
    chamber: z.enum(['house', 'senate', 'both']).optional().default('both'),
    days: z.number().optional().default(7).describe('Look back N days'),
    limit: z.number().optional().default(15),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const { chamber, days, limit } = ctx.input;
    
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - days);
    const cutoffStr = cutoffDate.toISOString().split('T')[0];
    
    const data = await fetchCongress('/bill/119', { limit: '100', sort: 'updateDate+desc' });
    
    let bills = (data.bills || []).filter((b: any) => {
      const actionDate = b.latestAction?.actionDate;
      if (!actionDate || actionDate < cutoffStr) return false;
      
      if (chamber === 'both') return true;
      const billChamber = b.originChamber?.toLowerCase();
      return billChamber === chamber;
    });
    
    return {
      output: {
        chamber,
        lookbackDays: days,
        cutoffDate: cutoffStr,
        count: bills.length,
        legislation: bills.slice(0, limit).map((b: any) => ({
          number: `${b.type}${b.number}`,
          title: b.title,
          chamber: b.originChamber,
          latestAction: b.latestAction?.text,
          actionDate: b.latestAction?.actionDate,
        })),
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 4 ($0.003): Bill Details ===
addEntrypoint({
  key: 'bill-details',
  description: 'Get full details for a specific bill including sponsors and actions',
  input: z.object({
    congress: z.number().describe('Congress number (e.g., 119)'),
    type: z.enum(['hr', 's', 'hjres', 'sjres', 'hconres', 'sconres', 'hres', 'sres']).describe('Bill type'),
    number: z.number().describe('Bill number'),
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const { congress, type, number } = ctx.input;
    
    const [billData, actionsData, sponsorsData] = await Promise.all([
      fetchCongress(`/bill/${congress}/${type}/${number}`),
      fetchCongress(`/bill/${congress}/${type}/${number}/actions`, { limit: '10' }).catch(() => ({ actions: [] })),
      fetchCongress(`/bill/${congress}/${type}/${number}/cosponsors`, { limit: '20' }).catch(() => ({ cosponsors: [] })),
    ]);
    
    const bill = billData.bill || {};
    
    return {
      output: {
        bill: {
          number: `${type.toUpperCase()}${number}`,
          congress,
          title: bill.title,
          introducedDate: bill.introducedDate,
          originChamber: bill.originChamber,
          policyArea: bill.policyArea?.name,
          subjects: bill.subjects?.legislativeSubjects?.slice(0, 5).map((s: any) => s.name) || [],
        },
        sponsor: bill.sponsors?.[0] ? {
          name: bill.sponsors[0].fullName,
          party: bill.sponsors[0].party,
          state: bill.sponsors[0].state,
        } : null,
        cosponsorsCount: sponsorsData.cosponsors?.length || 0,
        cosponsors: (sponsorsData.cosponsors || []).slice(0, 10).map((c: any) => ({
          name: c.fullName,
          party: c.party,
          state: c.state,
        })),
        recentActions: (actionsData.actions || []).slice(0, 5).map((a: any) => ({
          date: a.actionDate,
          text: a.text,
          chamber: a.actionCode?.startsWith('H') ? 'House' : 'Senate',
        })),
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 5 ($0.005): Policy Report ===
addEntrypoint({
  key: 'policy-report',
  description: 'Comprehensive legislative report on a policy topic',
  input: z.object({
    topic: z.string().describe('Policy topic to research'),
    congress: z.number().optional().default(119),
  }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    const { topic, congress } = ctx.input;
    
    // Search bills related to the topic
    const billsData = await fetchCongress(`/bill/${congress}`, { limit: '100' });
    
    const topicLower = topic.toLowerCase();
    const relevantBills = (billsData.bills || []).filter((b: any) => 
      b.title?.toLowerCase().includes(topicLower)
    );
    
    // Categorize by chamber and type
    const houseBills = relevantBills.filter((b: any) => b.originChamber === 'House');
    const senateBills = relevantBills.filter((b: any) => b.originChamber === 'Senate');
    
    // Get most recent actions
    const recentlyActed = relevantBills
      .filter((b: any) => b.latestAction?.actionDate)
      .sort((a: any, b: any) => b.latestAction.actionDate.localeCompare(a.latestAction.actionDate))
      .slice(0, 5);
    
    return {
      output: {
        topic,
        congress,
        summary: {
          totalBills: relevantBills.length,
          houseBills: houseBills.length,
          senateBills: senateBills.length,
        },
        topBills: relevantBills.slice(0, 10).map((b: any) => ({
          number: `${b.type}${b.number}`,
          title: b.title,
          chamber: b.originChamber,
          latestAction: b.latestAction?.text,
          actionDate: b.latestAction?.actionDate,
        })),
        recentActivity: recentlyActed.map((b: any) => ({
          number: `${b.type}${b.number}`,
          title: b.title?.substring(0, 80),
          action: b.latestAction?.text,
          date: b.latestAction?.actionDate,
        })),
        analysis: {
          chamberFocus: houseBills.length > senateBills.length ? 'House-led' : 'Senate-led',
          activityLevel: relevantBills.length > 20 ? 'High' : relevantBills.length > 5 ? 'Moderate' : 'Low',
        },
        fetchedAt: new Date().toISOString(),
        dataSource: 'Congress.gov API (live)',
      },
    };
  },
});

const port = Number(process.env.PORT ?? 3000);
console.log(`Congress Intel Agent running on port ${port}`);

export default { port, fetch: app.fetch };
