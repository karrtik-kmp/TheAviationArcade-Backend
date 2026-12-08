import { Module } from "@nestjs/common";
import { APP_CONFIG } from "../config/config.module.js";
import type { AppConfig } from "../config/config.module.js";
import { ContactController } from "./contact.controller.js";
import { ContactLimit } from "./contact-limit.js";
import { ContactWorker } from "./contact-worker.js";
import { ContactService } from "./contact.service.js";
import { CONTACT_MAILER, NodemailerMailer } from "./mailer.js";

/** Website contact form: the public route, the SMTP mailer (a DI token tests override), and the retry/retention worker. */
@Module({
  controllers: [ContactController],
  providers: [
    ContactService,
    ContactLimit,
    ContactWorker,
    { provide: CONTACT_MAILER, inject: [APP_CONFIG], useFactory: (config: AppConfig) => new NodemailerMailer(() => config.smtp) },
  ],
})
export class ContactModule {}
