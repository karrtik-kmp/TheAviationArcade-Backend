import { Body, Controller, Post, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { Public } from "../auth/public.decorator.js";
import { SkipClientVersion } from "../platform/client-version.js";
import { ContactLimit } from "./contact-limit.js";
import { ContactService } from "./contact.service.js";

/** POST /v1/public/contact (docs/plans/contact-form.md). Limits first (invalid bodies count), then validation in the service. */
@Public()
@SkipClientVersion()
@Controller("v1/public/contact")
export class ContactController {
  constructor(
    private readonly limit: ContactLimit,
    private readonly service: ContactService,
  ) {}

  @Post()
  async submit(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.limit.count(req.ip);
    const result = await this.service.submit(body);
    res.status(result.status === "sent" ? 201 : 202);
    return result;
  }
}
