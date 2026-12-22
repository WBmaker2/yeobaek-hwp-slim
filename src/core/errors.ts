/** 사용자에게 그대로 보여 줄 수 있는 오류. 예상하지 못한 오류와 구분한다. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}
