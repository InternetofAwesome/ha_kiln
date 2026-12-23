import esphome.codegen as cg
import esphome.config_validation as cv
from esphome.components import modbus_controller, sensor
from esphome.const import CONF_ID

DEPENDENCIES = ["modbus_controller"]
CODEOWNERS = []

n1050_ns = cg.esphome_ns.namespace("n1050_profile")
N1050Profile = n1050_ns.class_("N1050Profile", cg.Component)

CONF_MODBUS_CONTROLLER_ID = "modbus_controller_id"
CONF_PV = "pv_sensor"
CONF_SP = "sp_sensor"
CONF_STATUS2 = "status2_sensor"
CONF_STATUS3 = "status3_sensor"
CONF_HARD_MAX = "hard_max"
CONF_MIN_SP = "min_sp"
CONF_TOLERANCE = "tolerance"
CONF_TOLERANCE_WINDOW = "tolerance_window"
CONF_MARGIN = "margin"
CONF_DEADMAN = "deadman"
CONF_ALARM_TEMP = "alarm_temp"
CONF_ALARM_HYST = "alarm_hysteresis"
CONF_LBDT = "lbdt_minutes"
CONF_REARM = "rearm"
CONF_DEBUG = "debug"
CONF_TC = "thermocouple"
CONF_FILTER = "input_filter"
CONF_PB = "pid_pb"
CONF_IR = "pid_ir"
CONF_DT = "pid_dt"
CONF_CT = "cycle_time"
CONF_HYST = "onoff_hysteresis"
TC = {"J": 0, "K": 1, "T": 2, "S": 3}

# fkey is not offered: the manual's key-emulation register (117) lists P/UP/DOWN/BACK only, no F key code.
REARM = {"run_toggle": 0, "t1_write": 1}


def _check(config):
    if config[CONF_ALARM_TEMP] < config[CONF_HARD_MAX]:
        raise cv.Invalid("alarm_temp must be >= hard_max (the Hi alarm is the independent over-temp cut)")
    if config[CONF_MIN_SP] >= config[CONF_HARD_MAX]:
        raise cv.Invalid("min_sp must be below hard_max")
    return config


CONFIG_SCHEMA = cv.All(
    cv.Schema(
        {
            cv.GenerateID(): cv.declare_id(N1050Profile),
            cv.Required(CONF_MODBUS_CONTROLLER_ID): cv.use_id(modbus_controller.ModbusController),
            cv.Required(CONF_PV): cv.use_id(sensor.Sensor),
            cv.Required(CONF_SP): cv.use_id(sensor.Sensor),
            cv.Required(CONF_STATUS2): cv.use_id(sensor.Sensor),
            cv.Required(CONF_STATUS3): cv.use_id(sensor.Sensor),
            cv.Required(CONF_HARD_MAX): cv.float_range(min=30, max=1000),
            cv.Optional(CONF_MIN_SP, default=20.0): cv.float_range(min=0, max=100),
            cv.Required(CONF_TOLERANCE): cv.float_range(min=1, max=200),
            cv.Optional(CONF_TOLERANCE_WINDOW, default="120s"): cv.positive_time_period_seconds,
            cv.Optional(CONF_MARGIN, default="120s"): cv.positive_time_period_seconds,
            cv.Optional(CONF_DEADMAN, default="30s"): cv.All(
                cv.positive_time_period_seconds,
                cv.Range(min=cv.TimePeriod(seconds=6), max=cv.TimePeriod(seconds=5999)),
            ),
            cv.Required(CONF_ALARM_TEMP): cv.float_range(min=30, max=1000),
            cv.Optional(CONF_ALARM_HYST, default=5.0): cv.float_range(min=0.1, max=100),
            cv.Optional(CONF_LBDT, default=0): cv.int_range(min=0, max=999),
            cv.Optional(CONF_REARM, default="run_toggle"): cv.enum(REARM, lower=True),
            cv.Required(CONF_TC): cv.enum(TC, upper=True),
            cv.Optional(CONF_DEBUG, default=False): cv.boolean,
            cv.Optional(CONF_FILTER, default=5): cv.int_range(min=0, max=300),
            # PID terms are written on every start: copy autotune results here. pid_pb 0 = on/off control.
            cv.Optional(CONF_PB, default=0.0): cv.float_range(min=0, max=500),
            cv.Optional(CONF_IR, default=0.0): cv.float_range(min=0, max=30),
            cv.Optional(CONF_DT, default=0): cv.int_range(min=0, max=250),
            cv.Optional(CONF_CT, default=2.0): cv.float_range(min=0.5, max=100),
            cv.Optional(CONF_HYST, default=0.0): cv.float_range(min=0, max=100),
        }
    ).extend(cv.COMPONENT_SCHEMA),
    _check,
)


async def to_code(config):
    var = cg.new_Pvariable(config[CONF_ID])
    await cg.register_component(var, config)
    if config[CONF_DEBUG]:
        cg.add_define("USE_N1050_DEBUG")
    mc = await cg.get_variable(config[CONF_MODBUS_CONTROLLER_ID])
    cg.add(var.set_controller(mc))
    for key, setter in ((CONF_PV, "set_pv"), (CONF_SP, "set_sp"), (CONF_STATUS2, "set_status2"), (CONF_STATUS3, "set_status3")):
        s = await cg.get_variable(config[key])
        cg.add(getattr(var, setter)(s))
    cg.add(var.set_hard_max(config[CONF_HARD_MAX]))
    cg.add(var.set_min_sp(config[CONF_MIN_SP]))
    cg.add(var.set_tolerance(config[CONF_TOLERANCE], config[CONF_TOLERANCE_WINDOW].total_seconds))
    cg.add(var.set_margin(config[CONF_MARGIN].total_seconds))
    cg.add(var.set_deadman(config[CONF_DEADMAN].total_seconds))
    cg.add(var.set_alarm(config[CONF_ALARM_TEMP], config[CONF_ALARM_HYST]))
    cg.add(var.set_lbdt(config[CONF_LBDT]))
    cg.add(var.set_rearm_method(config[CONF_REARM]))
    cg.add(var.set_input(config[CONF_TC], config[CONF_FILTER]))
    cg.add(var.set_pid(config[CONF_PB], config[CONF_IR], config[CONF_DT], config[CONF_CT], config[CONF_HYST]))
