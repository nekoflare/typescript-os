// error 5:5: assigning to or deleting `super` properties is not supported yet
class Base {}
class Derived extends Base {
  m() {
    super.x = 1;
  }
}
