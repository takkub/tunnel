try { require('dotenv').config(); } catch {}
const { listDnsRecords } = require('./cloudflare-api');
const domains = require('./domains');
const ui = require('./ui-helper');

async function main() {
    ui.header('CNAME Checker', 'List all Tunnel CNAME records');

    // Every managed zone, each with its own domain token (else the global one).
    const zones = domains.listZoneCredentials().filter(z => z.apiToken);

    if (zones.length === 0) {
        ui.error('Missing Cloudflare configuration');
        console.log(`  ${ui.c.dim}Set the API token + a domain/zone in Settings, or ZONE_ID / CLOUDFLARE_API_TOKEN in your .env file${ui.c.reset}`);
        process.exit(1);
    }

    ui.step(1, 1, `${ui.icons.cloud} Fetching DNS records from Cloudflare...`);

    try {
        const records = [];
        for (const z of zones) records.push(...await listDnsRecords(z.zoneId, z.apiToken));

        const cnames = records.filter(r =>
            r.type === 'CNAME' &&
            r.content.includes('cfargotunnel.com')
        );

        if (cnames.length === 0) {
            ui.success('No Tunnel CNAME records found');
        } else {
            console.log('');
            ui.tableHeader(['NAME', 'TARGET'], [30, 40]);

            cnames.forEach(r => {
                ui.tableRow([r.name, r.content], [30, 40]);
            });

            console.log('');
            ui.info(`Found ${cnames.length} CNAME records`);
        }

    } catch (error) {
        ui.fail(`Error fetching records: ${error.message}`);
    }
}

main();
