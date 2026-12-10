import os, random, time, smtplib, ssl
from email.message import EmailMessage
import resend
from flask import Flask, request, jsonify
from flask_cors import CORS

app = Flask(__name__)
CORS(app)

resend.api_key = os.environ.get("RESEND_API_KEY", "").strip()
FROM_MAIL = os.environ.get("FROM_MAIL", "onboarding@resend.dev")  # 绑好域名后改成 no-reply@你的域名

# QQ 邮箱 SMTP（有授权码时优先使用，不需要域名）
SMTP_USER = os.environ.get("SMTP_USER", "").strip()
SMTP_PASS = os.environ.get("SMTP_PASS", "").strip()
SMTP_HOST = os.environ.get("SMTP_HOST", "smtp.qq.com")
SMTP_PORT = int(os.environ.get("SMTP_PORT", "465"))

codes = {}
CODE_TTL = 300   # 验证码 5 分钟有效
SEND_GAP = 60    # 同一邮箱 60 秒内不能重复发


def send_mail_smtp(to_addr: str, code: str):
    msg = EmailMessage()
    msg["Subject"] = "游戏注册验证码"
    sender = SMTP_USER if (FROM_MAIL.endswith("resend.dev") or not FROM_MAIL) else FROM_MAIL
    msg["From"] = sender
    msg["To"] = to_addr
    msg.set_content(f"您的验证码是：{code}\n5 分钟内有效，请勿泄露给他人。")
    msg.add_alternative(f"""<div style="font-family:-apple-system,'PingFang SC',sans-serif;max-width:480px;margin:0 auto;padding:24px">
      <h2>游戏注册验证码</h2>
      <p style="color:#444">您的验证码是：</p>
      <p style="font-size:32px;font-weight:700;letter-spacing:6px">{code}</p>
      <p style="color:#888;font-size:13px">5 分钟内有效，请勿泄露给他人。</p>
    </div>""", subtype="html")
    ctx = ssl.create_default_context()
    with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, context=ctx, timeout=20) as srv:
        srv.login(SMTP_USER, SMTP_PASS)
        srv.send_message(msg)
    return {"ok": True}


def send_mail(to_addr: str, code: str):
    html = f"""
    <div style="font-family:-apple-system,'PingFang SC',sans-serif;max-width:480px;margin:0 auto;padding:24px">
      <h2 style="margin:0 0 16px">游戏注册验证码</h2>
      <p style="color:#444">您的验证码是：</p>
      <p style="font-size:32px;font-weight:700;letter-spacing:6px;color:#111;margin:8px 0 20px">{code}</p>
      <p style="color:#888;font-size:13px">5 分钟内有效，请勿泄露给他人。如非本人操作，请忽略此邮件。</p>
    </div>
    """
    return resend.Emails.send({
        "from": FROM_MAIL,
        "to": [to_addr],
        "subject": "游戏注册验证码",
        "html": html,
    })


@app.route("/", methods=["GET"])
def health():
    # Render 健康检查用，必须返回 200
    return jsonify(ok=True, service="otp"), 200


@app.route("/send_code", methods=["POST"])
def send_code():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip()
    if "@" not in email or "." not in email.split("@")[-1]:
        return jsonify(ok=False, msg="邮箱格式不正确"), 400

    now = time.time()
    rec = codes.get(email)
    if rec and now - rec["last"] < SEND_GAP:
        left = int(SEND_GAP - (now - rec["last"]))
        return jsonify(ok=False, msg=f"请 {left} 秒后再试"), 429

    code = f"{random.randint(0, 999999):06d}"
    if SMTP_USER and SMTP_PASS:
        try:
            send_mail_smtp(email, code)
        except Exception as e:
            print("[SMTP ERROR]", repr(e)[:200], flush=True)
            return jsonify(ok=False, msg=f"发送失败：{e}"), 500
        codes[email] = {"code": code, "expire": now + CODE_TTL, "last": now}
        return jsonify(ok=True, msg="验证码已发送")
    if not resend.api_key:
        # 未配置密钥时的调试模式：不真发邮件，验证码打到日志
        print(f"[DEV] {email} => {code}", flush=True)
        codes[email] = {"code": code, "expire": now + CODE_TTL, "last": now}
        return jsonify(ok=True, msg="调试模式：验证码已写入服务端日志", dev=True)
    try:
        resp = send_mail(email, code)
        print("resend resp:", resp, flush=True)
    except Exception as e:
        return jsonify(ok=False, msg=f"发送失败：{e}"), 500

    codes[email] = {"code": code, "expire": now + CODE_TTL, "last": now}
    return jsonify(ok=True, msg="验证码已发送")


@app.route("/verify_code", methods=["POST"])
def verify_code():
    data = request.get_json(silent=True) or {}
    email = (data.get("email") or "").strip()
    code = (data.get("code") or "").strip()

    rec = codes.get(email)
    if not rec:
        return jsonify(ok=False, msg="请先获取验证码"), 400
    if time.time() > rec["expire"]:
        codes.pop(email, None)
        return jsonify(ok=False, msg="验证码已过期"), 400
    if code != rec["code"]:
        return jsonify(ok=False, msg="验证码错误"), 400

    codes.pop(email, None)
    return jsonify(ok=True, msg="验证成功")


@app.errorhandler(404)
def not_found(_e):
    return jsonify(ok=False, msg="接口不存在"), 404


@app.errorhandler(405)
def bad_method(_e):
    return jsonify(ok=False, msg="请求方法不允许"), 405


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 10000)))
