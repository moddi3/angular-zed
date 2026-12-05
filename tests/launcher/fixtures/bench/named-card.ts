import {Component} from '@angular/core';
import {BenchUser} from './bench-user';

@Component({
  selector: 'bench-named-card',
  templateUrl: './named-card.html',
})
export class NamedCard {
  user: BenchUser = {name: 'Linus', email: 'linus@example.com'};
}
