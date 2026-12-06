import { Module } from "@nestjs/common";
import { PolicyModule } from "../policy/policy.module";
import { FollowUpController } from "./follow-up.controller";

/** W-1490: the Follow up worklist (PrismaModule is global). PR-B adds the writer and the answer route. */
@Module({
  imports: [PolicyModule],
  controllers: [FollowUpController],
})
export class CollectionsModule {}
