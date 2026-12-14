import { Module } from "@nestjs/common";
import { PolicyModule } from "../policy/policy.module";
import { ContactLogController } from "./contact-log.controller";
import { FollowUpController } from "./follow-up.controller";
import { FollowUpService } from "./follow-up.service";

/** W-1490: the Follow up worklist (PrismaModule is global). W-1982 adds the contact log writer and routes. */
@Module({
  imports: [PolicyModule],
  controllers: [FollowUpController, ContactLogController],
  providers: [FollowUpService],
  exports: [FollowUpService],
})
export class CollectionsModule {}
