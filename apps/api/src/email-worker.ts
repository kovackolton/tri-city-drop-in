import 'reflect-metadata';
import { AppSettingsService } from './app-settings';
import { Database } from './database';
import { NotificationsService } from './notifications';
import { emailConfig, NotificationEmailWorker, ResendEmailSender } from './email-delivery';
import { emailDiagnostic } from './email-diagnostics';
import { EventPublicationService } from './event-publication';
async function main() {
  let stage = 'configuration';
  let db: Database | undefined;
  try {
    stage = 'database-connect';
    db = new Database();
    await db.$connect();
    stage = 'event-publication';
    const publication = await new EventPublicationService(db).publishDue();
    console.log(JSON.stringify({ publication }));
    if (publication.failed) process.exitCode = 1;
    stage = 'configuration';
    let config = emailConfig();
    if (!config) { console.log('Email delivery disabled. Scheduled event publication still runs.'); return; }
    stage = 'email-settings';
    config = await new AppSettingsService(db).effective(config);
    const worker = new NotificationEmailWorker(db, new NotificationsService(db), config, config.mode === 'resend' ? new ResendEmailSender(config) : undefined);
    stage = 'notification-generation';
    const generation = await worker.generate();
    stage = config.mode === 'preview' ? 'preview-rendering' : 'email-delivery';
    const delivery = await worker.deliver();
    console.log(JSON.stringify({ mode: config.mode, generation, delivery }));
    if (generation.refreshFailures || delivery.failed || delivery.unknown) process.exitCode = 1;
  } catch (error) {
    console.error(JSON.stringify(emailDiagnostic(stage, error))); process.exitCode = 1;
  } finally {
    if (db) try { await db.$disconnect(); } catch (error) { console.error(JSON.stringify(emailDiagnostic('database-disconnect', error))); process.exitCode = 1; }
  }
}
void main();
