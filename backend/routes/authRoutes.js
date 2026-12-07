import express from "express";
import { authenticate, authenticateIdentity, authorize } from "../middleware/auth.js";
import { handleSpreadsheetUpload } from "../middleware/upload.js";
import {
  loginLimiter,
  cognitoExchangeLimiter,
  forgotPasswordLimiter,
  resetPasswordLimiter,
  registerLimiter,
} from "../middleware/rateLimiter.js";
import {
  registerCompany,
  createUserUnderCompany,
  bulkImportDrivers,
  login,
  refresh,
  logout,
  forgotPassword,
  resetPassword,
  createFleetForMe,
  myMemberships,
  switchFleet,
} from "../controllers/authController.js";
import { cognitoExchange, confirmEmail } from "../controllers/cognitoController.js";
import { getFigbloomBar, getFigbloomSettings, openFigbloomCompany, startFigbloomSwitch } from "../controllers/figbloomController.js";

const router = express.Router();

router.post("/register-company", registerLimiter, registerCompany);
router.post("/login", loginLimiter, login);
// Figbloom sign-in (ERP/FLEET_COGNITO_CONTRACT.md): the web dashboard's
// callback page hands over the code from Cognito's hosted login.
router.post("/cognito/exchange", cognitoExchangeLimiter, cognitoExchange);
router.post("/confirm-email", cognitoExchangeLimiter, confirmEmail);
router.post("/refresh", refresh);
router.post("/logout", logout);
router.post("/forgot-password", forgotPasswordLimiter, forgotPassword);
router.post("/reset-password", resetPasswordLimiter, resetPassword);

// One account, many fleets (FLEET_MEMBERSHIPS_CONTRACT.md section 2): these
// work from any fleet the person is signed into, or none.
router.get("/memberships", authenticateIdentity, myMemberships);
router.post("/switch-fleet", authenticateIdentity, switchFleet);
router.post("/fleets", registerLimiter, authenticateIdentity, createFleetForMe);

// The ERP portal (ERP PORTAL_CONTRACT.md 5 and 11.3; lib/figbloomPortal.js): the dashboard's settings for it, the
// Figbloom bar's details, ?figbloom_company= links, and switching to the portal's account.
router.get("/figbloom-settings", getFigbloomSettings);
router.get("/figbloom-bar", authenticateIdentity, getFigbloomBar);
router.post("/figbloom-company", authenticateIdentity, openFigbloomCompany);
router.post("/figbloom-switch", cognitoExchangeLimiter, authenticateIdentity, startFigbloomSwitch);

router.post(
  "/users",
  authenticate,
  authorize("COMPANY_OWNER", "PLATFORM_ADMIN", "ADMIN"),
  createUserUnderCompany
);

router.post(
  "/users/bulk-import",
  authenticate,
  authorize("ADMIN", "COMPANY_OWNER", "PLATFORM_ADMIN"),
  handleSpreadsheetUpload,
  bulkImportDrivers
);

export default router;