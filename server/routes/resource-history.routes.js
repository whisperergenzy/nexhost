const express = require("express");
const authenticate = require("../middleware/auth");
const controller = require("../controllers/resource-history.controller");

const router = express.Router();
router.use(authenticate);
router.get("/", controller.list);
router.post("/collect", controller.collect);

module.exports = router;
