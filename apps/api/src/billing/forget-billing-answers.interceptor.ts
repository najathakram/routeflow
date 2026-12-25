import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  Optional,
} from "@nestjs/common";
import { finalize, type Observable } from "rxjs";
import { SubscriptionBillingExtras } from "./subscription-billing-extras";

/** W-3011: after any write to the business's own billing (refused ones too), the next read asks again. */
@Injectable()
export class ForgetBillingAnswers implements NestInterceptor {
  constructor(@Optional() private readonly extras?: SubscriptionBillingExtras) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest();
    const tenantId: string | null | undefined = req.user?.tenantId;
    if (req.method === "GET" || !tenantId) return next.handle();
    return next.handle().pipe(finalize(() => this.extras?.forget(tenantId)));
  }
}
