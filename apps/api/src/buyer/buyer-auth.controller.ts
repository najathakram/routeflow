import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import type { Response } from "express";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { BuyerAuthService } from "./buyer-auth.service";
import { BuyerJwtAuthGuard } from "./guards/buyer-jwt-auth.guard";
import { CurrentBuyer } from "./decorators/current-buyer.decorator";
import type { BuyerJwtPayload } from "./interfaces/buyer-jwt-payload.interface";
import { BuyerRegisterDto } from "./dto/buyer-register.dto";
import { BuyerLoginDto } from "./dto/buyer-login.dto";
import { BuyerRefreshDto } from "./dto/buyer-refresh.dto";
import { BuyerChangePasswordDto } from "./dto/buyer-change-password.dto";
import { BuyerSetPasswordDto } from "./dto/buyer-set-password.dto";
import { BuyerRequestPasswordResetDto } from "./dto/buyer-request-password-reset.dto";
import { BuyerResetPasswordDto } from "./dto/buyer-reset-password.dto";
import { BuyerUpdateAccountDto } from "./dto/buyer-update-account.dto";
import { BuyerVerifyEmailDto } from "./dto/buyer-verify-email.dto";
import { BuyerHandoffService } from "./buyer-handoff.service";
import { HandoffExchangeDto, HandoffMintDto } from "../auth/handoff/handoff.dto";
import {
  BUYER_REFRESH_COOKIE,
  assertCookieOriginAllowed,
  clearRefreshCookie,
  readRefreshCookie,
  setRefreshCookie,
} from "../auth/refresh-cookie";

@ApiTags("buyer-auth")
@Controller("buyer/auth")
export class BuyerAuthController {
  constructor(
    private readonly buyerAuthService: BuyerAuthService,
    private readonly buyerHandoff: BuyerHandoffService,
  ) {}

  // ─── #2653 in-app sign-in handoff (SA-542b), buyer realm ─────────────────────────

  @Post("handoff")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerJwtAuthGuard)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @ApiBearerAuth()
  @ApiOperation({ summary: "Mint a one-time code for the in-app web shell (buyer)" })
  mintHandoff(@CurrentBuyer() buyer: BuyerJwtPayload, @Body() dto: HandoffMintDto) {
    return this.buyerHandoff.mint(buyer, dto.deviceId);
  }

  @Post("handoff/exchange")
  @HttpCode(HttpStatus.OK)
  // The buyer login throttle: an exchange signs someone in.
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @ApiOperation({ summary: "Trade a one-time buyer handoff code for a fresh buyer session" })
  async exchangeHandoff(
    @Body() dto: HandoffExchangeDto,
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.buyerHandoff.exchange(dto.code, this.extractDeviceInfo(req));
    // B355: the same httpOnly buyer refresh cookie login() sets. The body still carries the token (dual mode).
    setRefreshCookie(res, BUYER_REFRESH_COOKIE, result.refreshToken);
    return result;
  }

  @Post("register")
  @HttpCode(HttpStatus.CREATED)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @ApiOperation({ summary: "Create a new buyer portal account" })
  async register(
    @Body() dto: BuyerRegisterDto,
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.buyerAuthService.register(dto, this.extractDeviceInfo(req));
    setRefreshCookie(res, BUYER_REFRESH_COOKIE, result.refreshToken);
    return result;
  }

  @Post("login")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60_000, limit: 10 } })
  @ApiOperation({ summary: "Login to buyer portal" })
  async login(
    @Body() dto: BuyerLoginDto,
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.buyerAuthService.login(dto, this.extractDeviceInfo(req));
    // B355 / SA-1419 S1: ALSO set the refresh token as an httpOnly cookie (the body still carries it: dual mode).
    setRefreshCookie(res, BUYER_REFRESH_COOKIE, result.refreshToken);
    return result;
  }

  @Post("refresh")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @ApiOperation({ summary: "Refresh buyer access token" })
  async refresh(
    @Body() dto: BuyerRefreshDto,
    @Req() req: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    // B355: prefer the httpOnly cookie, fall back to the body token (Expo mobile cannot use cookies). A refresh that
    // presents the COOKIE is CSRF-checked: an allow-listed Origin is required.
    const cookieToken = readRefreshCookie(req, BUYER_REFRESH_COOKIE);
    if (cookieToken) assertCookieOriginAllowed(req);
    const token = cookieToken ?? dto.refreshToken;
    if (!token) throw new UnauthorizedException("Invalid or expired refresh token");
    const result = await this.buyerAuthService.refresh(token, this.extractDeviceInfo(req));
    setRefreshCookie(res, BUYER_REFRESH_COOKIE, result.refreshToken);
    return result;
  }

  @Post("logout")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerJwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Logout and revoke all buyer refresh tokens" })
  logout(@CurrentBuyer() buyer: BuyerJwtPayload, @Res({ passthrough: true }) res: Response) {
    clearRefreshCookie(res, BUYER_REFRESH_COOKIE);
    return this.buyerAuthService.logout(buyer.sub);
  }

  @Delete("account")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerJwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Permanently delete buyer account (soft delete)" })
  deleteAccount(@CurrentBuyer() buyer: BuyerJwtPayload) {
    return this.buyerAuthService.deleteAccount(buyer.sub);
  }

  @Post("change-password")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerJwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Change buyer account password" })
  changePassword(@CurrentBuyer() buyer: BuyerJwtPayload, @Body() dto: BuyerChangePasswordDto) {
    return this.buyerAuthService.changePassword(buyer.sub, dto.currentPassword, dto.newPassword);
  }

  @Post("set-password")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerJwtAuthGuard)
  @ApiBearerAuth()
  @Throttle({ default: { ttl: 900_000, limit: 5 } }) // 5 per 15 min per IP — matches reset endpoints
  @ApiOperation({ summary: "Set a first password on a Google-only buyer account" })
  setPassword(
    @CurrentBuyer() buyer: BuyerJwtPayload,
    @Body() dto: BuyerSetPasswordDto,
    @Req() req: any,
  ) {
    return this.buyerAuthService.setPassword(
      buyer.sub,
      dto.newPassword,
      this.extractDeviceInfo(req),
    );
  }

  // ─── Password reset ───────────────────────────────────────────────────────────

  @Post("request-password-reset")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 900_000, limit: 5 } }) // 5 per 15 min per IP
  @ApiOperation({ summary: "Request a buyer password reset link" })
  requestPasswordReset(@Body() dto: BuyerRequestPasswordResetDto) {
    return this.buyerAuthService.requestPasswordReset(dto.email);
  }

  @Post("reset-password")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 900_000, limit: 5 } }) // 5 per 15 min per IP
  @ApiOperation({ summary: "Reset buyer password with token" })
  resetPassword(@Body() dto: BuyerResetPasswordDto) {
    return this.buyerAuthService.resetPassword(dto.token, dto.newPassword);
  }

  // ─── Email verification ───────────────────────────────────────────────────────

  @Post("verify-email")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 900_000, limit: 5 } }) // 5 per 15 min per IP — matches reset endpoints
  @ApiOperation({ summary: "Verify a buyer email address with an emailed token" })
  verifyEmail(@Body() dto: BuyerVerifyEmailDto) {
    return this.buyerAuthService.verifyEmail(dto.token);
  }

  @Post("resend-verification")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerJwtAuthGuard)
  @ApiBearerAuth()
  @Throttle({ default: { ttl: 900_000, limit: 5 } }) // 5 per 15 min per IP
  @ApiOperation({ summary: "Re-send the email verification link to the signed-in buyer" })
  resendVerification(@CurrentBuyer() buyer: BuyerJwtPayload) {
    return this.buyerAuthService.resendVerification(buyer.sub);
  }

  // ─── Profile ──────────────────────────────────────────────────────────────────

  @Get("profile")
  @UseGuards(BuyerJwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Get the buyer account profile (authoritative hasPassword read)" })
  getProfile(@CurrentBuyer() buyer: BuyerJwtPayload) {
    return this.buyerAuthService.getProfile(buyer.sub);
  }

  @Patch("profile")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerJwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Update buyer profile (name, phone, mobile)" })
  updateProfile(@CurrentBuyer() buyer: BuyerJwtPayload, @Body() dto: BuyerUpdateAccountDto) {
    return this.buyerAuthService.updateProfile(buyer.sub, dto);
  }

  // ─── Session management ───────────────────────────────────────────────────────

  @Get("sessions")
  @UseGuards(BuyerJwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "List active sessions for the current buyer" })
  listSessions(@CurrentBuyer() buyer: BuyerJwtPayload) {
    return this.buyerAuthService.listSessions(buyer.sub);
  }

  @Delete("sessions/:id")
  @HttpCode(HttpStatus.OK)
  @UseGuards(BuyerJwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Revoke a specific buyer session by ID" })
  revokeSession(@CurrentBuyer() buyer: BuyerJwtPayload, @Param("id") sessionId: string) {
    return this.buyerAuthService.revokeSession(buyer.sub, sessionId);
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private extractDeviceInfo(req: any) {
    const ua = (req.headers?.["user-agent"] as string) ?? undefined;
    const ip =
      (req.headers?.["x-forwarded-for"] as string)?.split(",")[0]?.trim() ??
      req.socket?.remoteAddress ??
      undefined;
    return { userAgent: ua, ipAddress: ip };
  }
}
