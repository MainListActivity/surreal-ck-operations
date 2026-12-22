/**
 * 故障单升级演练命令行入口（本机服务凭证）；云端老板端也通过 incident.drill 命令提供同一组操作。
 */
import { CompanyDatabase } from '../database.ts';
import { loadDatabaseConfig } from '../config.ts';
import { runIncidentDrillCli } from './incident-drill.ts';

const config = loadDatabaseConfig();
const company = new CompanyDatabase(config, { role: 'runner' });
try {
  await company.connect();
  const result = await runIncidentDrillCli(process.argv.slice(2), company);
  console.log(JSON.stringify(result));
} finally {
  await company.close();
}
